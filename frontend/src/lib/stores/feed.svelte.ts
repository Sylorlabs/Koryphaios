// Feed Store — handles feed entries and message display
// Split from the monolithic websocket.svelte.ts for better separation of concerns

import { SvelteMap } from 'svelte/reactivity';
import { untrack } from 'svelte';
import type { AgentIdentity, RunRevisionRef, TranscriptPart, WSMessage } from '@koryphaios/shared';
import { reduceTurnParts, turnEventFromWSMessage } from '@koryphaios/shared';
import { MANAGER_TURN_IDENTITY, partsToFeedEntries } from './transcript-turns';
import type { CompactionProgressPayload, ContextBreakdown } from '@koryphaios/shared';
import type { FeedEntry, FeedEntryType } from '$lib/types';
import { sessionStore } from './sessions.svelte';
import { onSessionRemoved, onSessionsRemoved } from './session-removal';
import { apiUrl } from '$lib/utils/api-url';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import {
  normalizeNativeToolName,
  normalizeToolName,
  toolPresentation,
} from '$lib/utils/tool-presentation';
import { setSessionMcpToolRegistry, type McpToolServerIdentity } from './mcp-tool-registry.svelte';
import {
  compareFeedChronology,
  insertByChronology,
  mergeFeedTimeline,
  omitArchivedToolDuplicates,
  operationalEntriesForReload,
  withoutAnalyzingThoughts,
} from '$lib/utils/feed-timeline';
import {
  chooseVariantRepresentative,
  type DisplayMessage,
  type MessageDisplayBoundary,
} from '$lib/utils/message-variants';
import {
  applyFeedVisibility,
  feedTargetKeysForEntry,
  makeClientFeedEntryId,
  type FeedTombstoneVisibility,
  type FeedVisibilityRecord,
} from '$lib/utils/feed-visibility';

export type { FeedEntry, FeedEntryType };

// ─── Constants ──────────────────────────────────────────────────────────────

// Routine inspection is useful while an agent works, but it is not a separate
// conversation item. Keep it in one collapsed "Explored codebase" group.
const EPHEMERAL_TOOLS = new Set([
  'ls',
  'list_directory',
  'read_file',
  'read_files',
  'read_subtree',
  'grep',
  'grep_search',
  'glob',
  'glob_search',
  'find',
  'codebase_search',
]);
const MAX_FEED_ENTRIES = 2000;
const MAX_FEED_VISIBILITY_TARGETS_PER_REQUEST = 256;
let feedIdCounter = 0;

// ─── Reactive State ──────────────────────────────────────────────────────────

let feed = $state<FeedEntry[]>([]);
let feedSessionId = $state('');
let loadingSessionId = $state('');
// Ownership token for the chat loading surface. The transcript is revealed
// only once the archived tool rows have joined the text history, so a
// superseded load must never clear a newer load's spinner, and a load that
// fails or is aborted must never leave one spinning forever.
let sessionLoadToken = 0;
// Enrichment is part of the initial layout (tool rows change the transcript's
// height). Give it a bounded wait rather than apiFetch's 30s default: a slow
// or wedged enrichment lane must not hold the whole chat behind a spinner.
const ENRICHMENT_TIMEOUT_MS = 3_000;
const ENRICHMENT_TIMED_OUT = Symbol('enrichment-timed-out');
// Bumped when the reader sends a message. The transcript uses it to make sure
// the appended row and the turn it starts never move a reader who is parked
// above the bottom: sending is their own action, so it must not re-anchor the
// viewport the way new agent output does.
let userSendRevision = $state(0);
let feedTransitionGeneration = 0;
let sessionRemovalGeneration = 0;
// History and live events can be causally interleaved after a reload. Track
// the committed snapshot by id rather than an array offset: an offset assumes
// history always precedes live rows and loses that property once canonical
// sequence ordering correctly places reasoning before a persisted answer.
let feedTransitionBaseIds = new Set<string>();
// Background readers subscribe only to their own lane. Ordinary feed writes
// and session activation must not subscribe a calling effect to that cache.
const backgroundLanes = new SvelteMap<string, { rows: FeedEntry[] }>();
const sessionFeedCache = {
  get: (id: string) => untrack(() => backgroundLanes.get(id)?.rows),
  set: (id: string, rows: FeedEntry[]) => backgroundLanes.set(id, { rows }),
  delete: (id: string) => backgroundLanes.delete(id),
};

function publishLanePatch(sessionId: string) {
  const rows = sessionFeedCache.get(sessionId);
  if (rows) sessionFeedCache.set(sessionId, rows);
}
const sessionMessageHistory = new Map<string, DisplayMessage[]>();
const olderMessagesBySession = new Map<string, boolean>();
const oldestMessageCursorBySession = new Map<string, string | null>();
let loadingOlderSessionId = $state('');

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

// ── Turn-scoped row continuation ───────────────────────────────────────────
// Answer text can continue across tool activity, so continuation deltas resolve
// the row they continue by identity rather than by "whatever happens to be
// last". Reasoning is deliberately different: a reasoning burst after a tool
// gets a new row so the transcript preserves the event order. agents.svelte.ts
// holds the drilldown mirror of this logic.
const feedStreamTargets = new Map<
  string,
  { sessionId: string; agentId: string; entryId: string }
>();
/** Turns that have ended: a later delta opens a new row instead of continuing
 *  a finished answer. Keyed by turn (session + agent). */
const closedFeedTurns = new Set<string>();

// ── Live manager turns (Invariants 1 and 2) ────────────────────────────────
// A manager turn is keyed by the message id it is persisted under. Its rows are
// the expansion of its folded parts (partsToFeedEntries), the same expansion a
// reload uses, so the streamed transcript and the reloaded one are one thing.
type LiveTurn = {
  sessionId: string;
  messageId: string;
  parts: TranscriptPart[];
  lastEpoch?: number;
  lastSequence?: number;
  lastTimestamp: number;
  /** Server timestamp when `stream.complete` arrived for this turn. */
  completedAt?: number;
};
const liveTurns = new Map<string, LiveTurn>();
/** Turns whose persisted message has been loaded. Their events are no longer
 *  folded: a reconnect replay that starts mid-turn would otherwise rebuild a
 *  partial turn over the persisted rows. */
const settledTurns = new Set<string>();

function liveTurnKey(sessionId: string, messageId: string): string {
  return `${sessionId}::${messageId}`;
}

function forgetLiveTurnsForSession(sessionId: string): void {
  const prefix = `${sessionId}::`;
  for (const key of [...liveTurns.keys()]) if (key.startsWith(prefix)) liveTurns.delete(key);
  for (const key of [...settledTurns]) if (key.startsWith(prefix)) settledTurns.delete(key);
}

function feedTurnKey(sessionId: string, agentId: string): string {
  return `${sessionId}::${agentId}`;
}

/** The row this delta continues within its session lane, or null when the turn
 *  has no open row (new turn, ended turn, or a user message started a new one). */
function openFeedStreamTarget(
  entries: FeedEntry[],
  targetKey: string,
  turnKey: string,
  entry: FeedEntry,
): FeedEntry | null {
  if (closedFeedTurns.has(turnKey)) return null;
  // A user message is a hard row boundary: it starts a new turn, so nothing
  // before it may be continued.
  const boundary = entries.findLastIndex((row) => row.type === 'user_message');
  const floor = boundary + 1;
  const recorded = feedStreamTargets.get(targetKey);
  const target = findContinuationRow(entries, entry, {
    floor,
    recordedEntryId: recorded?.entryId,
  });
  // Superseded by a new turn (or evicted) — stop honouring it.
  if (!target && recorded) feedStreamTargets.delete(targetKey);
  return target;
}

type DurableClientFeedEntry = { id: string; kind: 'client_error'; text: string; timestamp: number };
type SessionFeedPersistence = {
  entries: DurableClientFeedEntry[];
  tombstones: FeedVisibilityRecord[];
  loaded: boolean;
};
const sessionFeedPersistence = new Map<string, SessionFeedPersistence>();
const feedPersistenceLoads = new Map<string, Promise<SessionFeedPersistence | null>>();
// Message IDs deleted client-side but possibly still present in an in-flight
// fetch response. loadSessionMessages filters these out so a reload that was
// already underway when the user deleted a message can't bring it back.
// The backend deletion is permanent, so this only guards the race window.
const deletedMessageIds = new Set<string>();

// Cache for grouped feed — rebuild only on structural changes, not per token
let lastGroupedFeed = $state<FeedEntry[]>([]);
let feedVersion = $state(0);
let streamingRevision = $state(0);
let streamingRevisionTimer: ReturnType<typeof setTimeout> | undefined;

function bumpStreamingRevision(): void {
  if (streamingRevisionTimer !== undefined) return;
  streamingRevisionTimer = setTimeout(() => {
    streamingRevisionTimer = undefined;
    streamingRevision++;
  }, 32);
}

function resetStreamingRevision(): void {
  if (streamingRevisionTimer !== undefined) clearTimeout(streamingRevisionTimer);
  streamingRevisionTimer = undefined;
  streamingRevision = 0;
}

// Track analyzing thought index to avoid O(N) filtering
let analyzingThoughtId = $state<string | null>(null);
// A thought can arrive as one buffered provider event. Keep the server time at
// which the agent entered its thinking state so that case still has an honest
// elapsed duration instead of being displayed as 0.0s.
// Keyed by feedTurnKey(sessionId, agentId): the same agentId in two chats is two
// independent reasoning clocks.
const activeThinkingStartedAt = new Map<string, number>();

/** Forget the reasoning clocks of one session only. */
function clearThinkingClocksForSession(sessionId: string): void {
  if (!sessionId) return;
  const prefix = `${sessionId}::`;
  for (const key of [...activeThinkingStartedAt.keys()]) {
    if (key.startsWith(prefix)) activeThinkingStartedAt.delete(key);
  }
}

// Rebuilding the grouped view is O(feed). A replay burst lands hundreds of
// lane mutations back-to-back and none of them is visible yet — the rows
// appear in one settle when the burst flushes, so per-event rebuilds here are
// pure main-thread waste on exactly the path that makes opening a chat feel
// slow. Authoritative commits (history merges, resets) call
// rebuildGroupedFeedNow so they always render regardless of replay state.
let groupRebuildHold = 0;
let groupRebuildDirty = false;

function rebuildGroupedFeedCache(): void {
  if (groupRebuildHold > 0 || (feedSessionId !== '' && replayQuietTimers.has(feedSessionId))) {
    groupRebuildDirty = true;
    return;
  }
  lastGroupedFeed = getGroupedEntries(feed);
}

function rebuildGroupedFeedNow(): void {
  groupRebuildDirty = false;
  lastGroupedFeed = getGroupedEntries(feed);
}

function releaseGroupRebuild(): void {
  if (groupRebuildHold === 0 && groupRebuildDirty) rebuildGroupedFeedNow();
}

function cloneEntries(entries: FeedEntry[]): FeedEntry[] {
  return entries.map((entry) => ({
    ...entry,
    metadata: entry.metadata ? { ...entry.metadata } : entry.metadata,
    entries: entry.entries ? cloneEntries(entry.entries) : entry.entries,
  }));
}

function persistenceForSession(sessionId: string): SessionFeedPersistence {
  return (
    sessionFeedPersistence.get(sessionId) ?? {
      entries: [],
      tombstones: [],
      loaded: false,
    }
  );
}

function visibleEntriesForSession(sessionId: string, entries: readonly FeedEntry[]): FeedEntry[] {
  const persistence = persistenceForSession(sessionId);
  return applyFeedVisibility(entries, persistence.tombstones);
}

/** The session a rendered row was written for. Empty when the row carries no
 *  identity; callers must not substitute the displayed chat for it. */
function entrySessionId(entry: FeedEntry): string {
  const direct = entry.metadata?.sessionId;
  if (typeof direct === 'string' && direct) return direct;
  for (const child of entry.entries ?? []) {
    const childSessionId = entrySessionId(child);
    if (childSessionId) return childSessionId;
  }
  return '';
}

/** True when a session's rows are the ones currently rendered. This selects
 *  which array a lane operation reads; it never decides which session a write
 *  belongs to. */
function isDisplayedLane(sessionId: string): boolean {
  return !!sessionId && feedSessionId === sessionId;
}

function applyDurableVisibilityToSession(sessionId: string): void {
  if (!sessionId) return;
  let changed = false;
  if (feedSessionId === sessionId) {
    feed = visibleEntriesForSession(sessionId, feed);
    changed = true;
  }
  const cached = sessionFeedCache.get(sessionId);
  if (cached) {
    sessionFeedCache.set(sessionId, cloneEntries(visibleEntriesForSession(sessionId, cached)));
  } else if (feedSessionId === sessionId) {
    sessionFeedCache.set(sessionId, cloneEntries(feed));
  }
  if (changed) {
    feedVersion++;
    rebuildGroupedFeedCache();
  }
}

function decorateEntryForSession(sessionId: string, entry: FeedEntry): FeedEntry | null {
  return visibleEntriesForSession(sessionId, [entry])[0] ?? null;
}

function persistedClientErrorEntries(sessionId: string): FeedEntry[] {
  return persistenceForSession(sessionId).entries.map((entry) => ({
    id: `client-${entry.id}`,
    timestamp: entry.timestamp,
    type: 'error' as const,
    agentId: 'kory-manager',
    agentName: 'Kory',
    glowClass: '',
    text: entry.text,
    metadata: {
      sessionId,
      source: 'client',
      clientEntryId: entry.id,
      persistedClientError: true,
    },
  }));
}

async function loadFeedPersistence(
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionFeedPersistence | null> {
  if (!sessionId) return null;
  const existing = persistenceForSession(sessionId);
  if (existing.loaded) return existing;
  const inFlight = feedPersistenceLoads.get(sessionId);
  if (inFlight) return inFlight;
  const removalGeneration = sessionRemovalGeneration;
  const request = apiFetch(apiUrl(`/api/sessions/${sessionId}/feed`), { signal })
    .then(async (response) => {
      const result = await parseJsonResponse<{
        ok?: boolean;
        data?: {
          entries?: DurableClientFeedEntry[];
          tombstones?: FeedVisibilityRecord[];
        };
      }>(response);
      if (!response.ok || result.ok !== true) return null;
      if (
        sessionRemovalGeneration !== removalGeneration ||
        feedPersistenceLoads.get(sessionId) !== request
      ) {
        return null;
      }
      const prior = persistenceForSession(sessionId);
      const entries = new Map<string, DurableClientFeedEntry>();
      for (const entry of result.data?.entries ?? []) {
        if (
          entry?.kind === 'client_error' &&
          typeof entry.id === 'string' &&
          typeof entry.text === 'string' &&
          Number.isSafeInteger(entry.timestamp)
        ) {
          entries.set(entry.id, entry);
        }
      }
      // Preserve a just-created local row while its write races this snapshot.
      for (const entry of prior.entries) entries.set(entry.id, entry);
      const tombstones = new Map<string, FeedTombstoneVisibility>();
      for (const record of result.data?.tombstones ?? []) {
        if (
          typeof record?.targetKey === 'string' &&
          (record.visibility === 'hidden' || record.visibility === 'deleted')
        ) {
          tombstones.set(record.targetKey, record.visibility);
        }
      }
      for (const record of prior.tombstones) tombstones.set(record.targetKey, record.visibility);
      const state: SessionFeedPersistence = {
        entries: [...entries.values()],
        tombstones: [...tombstones.entries()].map(([targetKey, visibility]) => ({
          targetKey,
          visibility,
        })),
        loaded: true,
      };
      sessionFeedPersistence.set(sessionId, state);
      applyDurableVisibilityToSession(sessionId);
      return state;
    })
    .catch(() => null)
    .finally(() => {
      if (feedPersistenceLoads.get(sessionId) === request) feedPersistenceLoads.delete(sessionId);
    });
  feedPersistenceLoads.set(sessionId, request);
  return request;
}

/**
 * Atomically move the visible feed to another session. The old feed is saved
 * under its owner and the target's last complete snapshot is restored
 * immediately, so rapid switching never shows another chat. The visible feed
 * stays behind the loading state until the target's fresh history has landed.
 */
function activateSessionFeed(sessionId: string): number {
  if (feedSessionId === sessionId) return feedTransitionGeneration;
  const previousSessionId = feedSessionId;
  // A burst aimed at the chat being left must not cover the one being opened.
  endReplayBurst();
  if (feedSessionId) {
    // A reasoning block still running in the chat the reader is leaving must be
    // sealed, or reopening it shows a stopwatch climbing from a start timestamp
    // whose origin the reader can no longer see.
    sealThinkingInLane(feedSessionId, feed, undefined, 0, false);
    sessionFeedCache.set(feedSessionId, cloneEntries(feed));
  }
  feedTransitionGeneration++;
  feedSessionId = sessionId;
  const snapshot = sessionId ? sessionFeedCache.get(sessionId) : undefined;
  feed = snapshot ? cloneEntries(snapshot) : [];
  // A cached snapshot is already a readable transcript: reveal it at the
  // remembered position and let the fresh history merge in place. Hiding it
  // behind the loading surface for a fetch the reader cannot watch is what
  // made switching back to a chat feel like opening it cold. With no snapshot
  // there is nothing to show, so the load owns the surface as before.
  if (snapshot?.length) {
    loadingSessionId = '';
    sessionLoadToken++;
  } else {
    beginSessionLoad(sessionId);
  }
  // Message history is a rehydratable duplicate of the feed cache. Keep it
  // only for the session being opened so switching through many large chats
  // cannot retain a second full copy of every transcript indefinitely.
  if (previousSessionId) {
    sessionMessageHistory.delete(previousSessionId);
    olderMessagesBySession.delete(previousSessionId);
    oldestMessageCursorBySession.delete(previousSessionId);
  }
  feedTransitionBaseIds = new Set(feed.map((entry) => entry.id));
  resetStreamingRevision();
  analyzingThoughtId = null;
  // Only the chat being left loses its clocks; the target's (and any background
  // chat's) live reasoning timers keep running.
  clearThinkingClocksForSession(previousSessionId);
  deletedMessageIds.clear();
  feedVersion++;
  rebuildGroupedFeedNow();
  return feedTransitionGeneration;
}

// A replay is one durable burst, not live streaming. The server sends the
// whole event log back-to-back on subscribe. Expanding every replayed delta
// into its lane on arrival is the expensive part of opening a chat: each
// event re-expanded its turn's rows and regrouped the whole feed, only for
// the history projection to supersede most of those rows a moment later.
// The burst is tracked per session, turn expansion and feed regrouping are
// deferred until the burst ends, and the transcript reveals at the state the
// agent is actually at — one publish per turn, not one per event.
const REPLAY_QUIET_MS = 180;
const replayQuietTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Live turns folded from replayed events whose row expansion is deferred
 *  until the session's burst ends or authoritative history merges them. */
const replayDeferredTurns = new Map<string, Set<string>>();
// Bumped whenever the replaying-session set changes so isReplayingSession
// stays reactive for consumers that derive from it.
let replaySessionsVersion = $state(0);

/** Note one replayed event. The burst ends after a quiet beat with no events. */
function noteReplayBurst(sessionId: string): void {
  if (!sessionId) return;
  const existing = replayQuietTimers.get(sessionId);
  if (existing !== undefined) clearTimeout(existing);
  replayQuietTimers.set(
    sessionId,
    setTimeout(() => finishReplayBurst(sessionId), REPLAY_QUIET_MS),
  );
  replaySessionsVersion++;
}

function finishReplayBurst(sessionId: string): void {
  const timer = replayQuietTimers.get(sessionId);
  if (timer === undefined) return;
  clearTimeout(timer);
  replayQuietTimers.delete(sessionId);
  replaySessionsVersion++;
  flushReplayTurns(sessionId);
}

/** Expand every deferred turn of a session once, then regroup once. */
function flushReplayTurns(sessionId: string): void {
  const deferred = replayDeferredTurns.get(sessionId);
  replayDeferredTurns.delete(sessionId);
  groupRebuildHold++;
  try {
    for (const key of deferred ?? []) {
      const turn = liveTurns.get(key);
      // Settled turns were dropped from liveTurns when their persisted rows
      // committed; the history projection already renders them.
      if (turn) publishLiveTurnNow(turn);
    }
  } finally {
    groupRebuildHold--;
    releaseGroupRebuild();
  }
}

/** End every in-flight burst, e.g. when the visible feed moves chats. The
 *  deferred turns still publish — into their own lanes — so a switch never
 *  loses evidence whose ingress cursor already advanced. */
function endReplayBurst(): void {
  const sessions = [...replayQuietTimers.keys()];
  for (const timer of replayQuietTimers.values()) clearTimeout(timer);
  replayQuietTimers.clear();
  if (sessions.length > 0) replaySessionsVersion++;
  for (const sessionId of sessions) flushReplayTurns(sessionId);
}

/** Forget a session's burst and deferred turns entirely — the session was
 *  erased or its branch discarded, so there is nothing left to publish. */
function dropReplayStateForSession(sessionId: string): void {
  const timer = replayQuietTimers.get(sessionId);
  if (timer !== undefined) clearTimeout(timer);
  if (replayQuietTimers.delete(sessionId)) replaySessionsVersion++;
  replayDeferredTurns.delete(sessionId);
}

/** Start owning the loading surface for a session that is being opened. */
function beginSessionLoad(sessionId: string): void {
  sessionLoadToken++;
  loadingSessionId = sessionId;
}

/** Release it only if this load still owns it. */
function endSessionLoad(token: number, sessionId: string): void {
  if (token !== sessionLoadToken) return;
  if (ownsFeed(sessionId) && loadingSessionId === sessionId) loadingSessionId = '';
}

function finishSessionLoad(sessionId: string, generation?: number): void {
  if (ownsFeed(sessionId, generation) && loadingSessionId === sessionId) {
    loadingSessionId = '';
  }
  // A load that lost its scope must not release a newer load's spinner.
  sessionLoadToken++;
}

function ownsFeed(sessionId: string, generation?: number): boolean {
  return (
    !!sessionId &&
    feedSessionId === sessionId &&
    sessionStore.activeSessionId === sessionId &&
    (generation === undefined || generation === feedTransitionGeneration)
  );
}

/** Read the tail from the same session lane that addFeedEntryForSession writes. */
function lastEntryForSession(sessionId: string): FeedEntry | undefined {
  return ownsFeed(sessionId) ? feed.at(-1) : sessionFeedCache.get(sessionId)?.at(-1);
}

/**
 * Newest tool row of the current turn for a session, so surfaces outside the
 * transcript (the sidebar) can render the same ToolActivityIcon the chat shows.
 * Scanning stops at the user's message so a previous turn never leaks in.
 */
function latestToolEntryForSession(sessionId: string): FeedEntry | undefined {
  void feedVersion;
  const lane = laneEntries(sessionId);
  if (!lane) return undefined;
  for (let i = lane.length - 1; i >= 0; i--) {
    const entry = lane[i];
    if (entry.type === 'user_message') return undefined;
    if (entry.type === 'tool_call' || entry.type === 'tool_result' || entry.type === 'tool_group')
      return entry;
  }
  return undefined;
}

function patchGroupedFeedEntry(
  entryId: string,
  text: string,
  timestamp: number,
  extra?: Partial<FeedEntry>,
): void {
  for (let i = lastGroupedFeed.length - 1; i >= 0; i--) {
    const grouped = lastGroupedFeed[i];
    if (grouped.id === entryId) {
      grouped.text = text;
      grouped.timestamp = timestamp;
      if (extra) Object.assign(grouped, extra);
      return;
    }
    if (grouped.entries?.length) {
      const sub = grouped.entries[grouped.entries.length - 1];
      if (sub?.id === entryId) {
        sub.text = text;
        sub.timestamp = timestamp;
        if (extra) Object.assign(sub, extra);
        return;
      }
    }
  }
}

// Structural changes bump feedVersion; streaming text bumps streamingRevision only
let groupedFeed = $derived.by(() => {
  const _structure = feedVersion;
  const _stream = streamingRevision;
  void _structure;
  void _stream;
  return lastGroupedFeed;
});

// ─── Glow Class Resolver ────────────────────────────────────────────────────

/** Reverse of resolveGlowClass, for entries that only carry a glow class. */
function glowToDomain(glow: string): string {
  switch (glow) {
    case 'glow-codex':
      return 'frontend';
    case 'glow-google':
      return 'backend';
    case 'glow-test':
      return 'test';
    case 'glow-claude':
      return 'general';
    default:
      return 'general';
  }
}

function resolveGlowClass(agent?: AgentIdentity): string {
  if (!agent) return '';
  switch (agent.domain) {
    case 'frontend':
      return 'glow-codex';
    case 'backend':
      return 'glow-google';
    case 'general':
      return 'glow-claude';
    case 'review':
      return 'glow-claude';
    case 'test':
      return 'glow-test';
    default:
      return '';
  }
}

function nextFeedId(prefix: string): string {
  return `${prefix}-${++feedIdCounter}`;
}

// ─── Feed Actions ────────────────────────────────────────────────────────────

/** A reasoning delta continues a reasoning row, but any other row closes the
 *  current reasoning segment so the next thinking delta opens a new row at its
 *  real position in the event stream. */
function closeReasoningSegment(
  sessionId: string,
  entry: Pick<FeedEntry, 'type' | 'agentId'>,
): void {
  if (entry.type === 'thinking') return;
  const lane = `${sessionId}::${entry.agentId}`;
  feedStreamTargets.delete(continuationTargetKey(lane, 'thinking', false));
  feedStreamTargets.delete(continuationTargetKey(lane, 'thinking', true));
}

/** Append an already-decorated row to the displayed lane. */
function appendDisplayedEntry(sessionId: string, visible: FeedEntry): FeedEntry {
  const newEntry: FeedEntry = { ...visible, id: nextFeedId('fe') };
  closeReasoningSegment(sessionId, newEntry);
  if (
    newEntry.type === 'thought' &&
    ((newEntry.metadata as { phase?: string })?.phase === 'analyzing' ||
      newEntry.text === 'Preparing provider request...')
  ) {
    analyzingThoughtId = newEntry.id;
  }
  insertByChronology(feed, newEntry);
  if (feed.length > MAX_FEED_ENTRIES) feed.splice(0, feed.length - MAX_FEED_ENTRIES);
  feedVersion++;
  rebuildGroupedFeedCache();
  return newEntry;
}

/** Append an already-decorated row to a background session's cached lane. */
function appendCachedEntry(sessionId: string, visible: FeedEntry): FeedEntry {
  const newEntry: FeedEntry = { ...visible, id: nextFeedId('fe') };
  closeReasoningSegment(sessionId, newEntry);
  const cached = sessionFeedCache.get(sessionId) ?? [];
  insertByChronology(cached, newEntry);
  if (cached.length > MAX_FEED_ENTRIES) cached.splice(0, cached.length - MAX_FEED_ENTRIES);
  sessionFeedCache.set(sessionId, cached);
  return newEntry;
}

/** System markers written by a Stop. The live system.info event, its replay,
 *  and the persisted system row all describe one stop; never render two. */
const STOP_MARKER_TEXTS = new Set([
  'Stopped by user.',
  'Stopped: this turn reached its time limit.',
  'Stopped due to looping.',
]);
/** A live stop marker and its persisted row are emitted within seconds of
 *  each other (the cancel route waits briefly for the run owner to settle). */
const STOP_MARKER_DEDUPE_WINDOW_MS = 15_000;

function isStopMarkerEntry(entry: FeedEntry): boolean {
  return entry.type === 'system' && STOP_MARKER_TEXTS.has(entry.text);
}

function isSameStopMarker(a: FeedEntry, b: FeedEntry): boolean {
  return (
    isStopMarkerEntry(a) &&
    isStopMarkerEntry(b) &&
    a.text === b.text &&
    Math.abs(a.timestamp - b.timestamp) <= STOP_MARKER_DEDUPE_WINDOW_MS
  );
}

/** Drop live/replayed stop markers when the persisted history already carries
 *  the matching system row for the same stop. The history row stays visible. */
function omitPersistedStopMarkers(
  history: ReadonlyArray<FeedEntry>,
  live: ReadonlyArray<FeedEntry>,
): FeedEntry[] {
  const persisted = history.filter(isStopMarkerEntry);
  if (persisted.length === 0) return [...live];
  return live.filter(
    (entry) => !isStopMarkerEntry(entry) || !persisted.some((row) => isSameStopMarker(row, entry)),
  );
}

/**
 * The single duplicate rule for every lane, displayed or cached. A replayed
 * event carries the (epoch, sequence) of the row it already produced, and a
 * backend error pair with identical text inside one burst is one event that
 * arrived twice.
 */
function isDuplicateLaneEntry(lane: readonly FeedEntry[], visible: FeedEntry): boolean {
  const epoch = visible.metadata?.eventEpoch;
  const sequence = visible.metadata?.sequenceStart;
  const last = lane.at(-1);
  const lastEpoch = last?.metadata?.eventEpoch;
  const lastSequence = last?.metadata?.sequenceEnd ?? last?.metadata?.sequenceStart;
  const duplicateErrorPair =
    visible.type === 'error' &&
    last?.type === 'error' &&
    last.text === visible.text &&
    ((visible.timestamp - last.timestamp >= 0 && visible.timestamp - last.timestamp < 3_000) ||
      (Number.isSafeInteger(epoch) &&
        Number.isSafeInteger(sequence) &&
        lastEpoch === epoch &&
        Number(lastSequence) + 1 === Number(sequence)));
  if (duplicateErrorPair) return true;
  // Scan the whole lane: a status or tool row can land between the cancel
  // notification and the manager's stop event. An adjacent-pair check alone
  // let that interleaving render the same stop twice.
  const duplicateStopMarker =
    isStopMarkerEntry(visible) && lane.some((candidate) => isSameStopMarker(candidate, visible));
  if (duplicateStopMarker) return true;
  // One "Used skill" row per skill per turn: an auto-fed `kory.skill` row and
  // an explicit load_skill_detail / remind_of_skill tool row for the same
  // skill in the same turn are one load shown twice. Suppress the second.
  const skillNameOf = (entry: FeedEntry): string | undefined => {
    if (entry.type === 'skill')
      return typeof entry.metadata?.skillName === 'string' ? entry.metadata.skillName : entry.text;
    const call = entry.metadata?.toolCall as { name?: unknown; input?: unknown } | undefined;
    const result = entry.metadata?.toolResult as { name?: unknown; output?: unknown } | undefined;
    const names = [call?.name, result?.name].filter(
      (value): value is string => typeof value === 'string',
    );
    const bare = names.map((raw) =>
      raw
        .replace(/^.*kory__/, '')
        .split(/[./]/)
        .pop()
        ?.toLowerCase(),
    );
    if (!bare.some((value) => value === 'load_skill_detail' || value === 'remind_of_skill'))
      return undefined;
    const input = call?.input as Record<string, unknown> | undefined;
    const fromInput =
      typeof input?.name === 'string'
        ? input.name
        : typeof input?.skill === 'string'
          ? (input.skill as string)
          : undefined;
    if (fromInput) return fromInput;
    const output = typeof result?.output === 'string' ? result.output : '';
    const match = output.match(/^#\s+([a-z0-9-]+)/m) ?? output.match(/Reminder:\s+([a-z0-9-]+)/);
    return match?.[1];
  };
  const visibleSkill = skillNameOf(visible);
  if (visibleSkill && lane.some((candidate) => skillNameOf(candidate) === visibleSkill)) {
    return true;
  }
  return lane.some(
    (candidate) =>
      Number.isSafeInteger(epoch) &&
      Number.isSafeInteger(sequence) &&
      candidate.metadata?.eventEpoch === epoch &&
      candidate.metadata?.sequenceStart === sequence,
  );
}

/**
 * Record a row for a session. The displayed chat and a background chat go
 * through the same duplicate rule; only the destination array differs.
 * Preserves a durable event even when its session is running in the
 * background: the realtime ingress cursor is per session and advances for
 * background subscriptions too.
 */
function addFeedEntryForSession(sessionId: string, entry: Omit<FeedEntry, 'id'>): void {
  if (!sessionId) return;
  const visible = decorateEntryForSession(sessionId, { ...entry, id: 'pending-feed-entry' });
  if (!visible) return;
  if (isDisplayedLane(sessionId)) {
    if (isDuplicateLaneEntry(feed, visible)) return;
    appendDisplayedEntry(sessionId, visible);
    return;
  }
  if (isDuplicateLaneEntry(sessionFeedCache.get(sessionId) ?? [], visible)) return;
  appendCachedEntry(sessionId, visible);
}

/** Continue or create a streamed row (text, reasoning, tool activity) for a
 *  session. Continuations resolve by identity within that session's lane. */
function accumulateFeedEntry(sessionId: string, entry: Omit<FeedEntry, 'id'>) {
  if (!sessionId) return;
  const visible = decorateEntryForSession(sessionId, { ...entry, id: 'pending-feed-entry' });
  if (!visible) return;
  entry = visible;
  const displayed = isDisplayedLane(sessionId);
  const lane = displayed ? feed : (sessionFeedCache.get(sessionId) ?? []);
  const lastIdx = lane.length - 1;
  const last = lastIdx >= 0 ? lane[lastIdx] : null;
  const continuesTurn = isTranscriptContinuation(entry.type);
  const turnKey = feedTurnKey(sessionId, entry.agentId);
  const targetKey = continuationTargetKey(
    `${sessionId}::${entry.agentId}`,
    entry.type,
    entry.userHidden,
  );
  // A continuation delta resolves the row it continues by identity, not by
  // "whatever is last": a tool call or another agent's row landing mid-sentence
  // must not split this turn's text or reasoning into two rows.
  const target = continuesTurn
    ? openFeedStreamTarget(lane, targetKey, turnKey, entry as FeedEntry)
    : last &&
        last.type === entry.type &&
        last.agentId === entry.agentId &&
        Boolean(last.userHidden) === Boolean(entry.userHidden)
      ? last
      : null;

  if (target) {
    const updates: Partial<FeedEntry> = {
      // Replayed reasoning updates can carry the complete current block rather
      // than a token delta. Do not duplicate the block when the server repeats
      // the same text while advancing its timestamp/duration.
      text:
        target.type === 'thinking' && target.text === entry.text
          ? target.text
          : target.text + entry.text,
      timestamp: entry.timestamp,
      userHidden: entry.userHidden,
    };

    if (target.type === 'thinking') {
      Object.assign(updates, resumeThinkingTiming(target, entry));
    }
    // Redacted-thinking progress (token estimates) rides in metadata and must
    // keep updating as new deltas land - monotonically (provider estimates can
    // arrive out of order; the display must never count down).
    if (entry.metadata && Object.keys(entry.metadata).length > 0) {
      const merged = { ...target.metadata, ...entry.metadata } as Record<string, unknown>;
      const prevTok =
        (target.metadata as { thinkingTokens?: number } | undefined)?.thinkingTokens ?? 0;
      const nextTok = (entry.metadata as { thinkingTokens?: number }).thinkingTokens ?? 0;
      if (prevTok || nextTok) merged.thinkingTokens = Math.max(prevTok, nextTok);
      const priorSequence = Number(target.metadata?.sequenceStart);
      const nextSequence = Number(entry.metadata.sequenceStart);
      if (Number.isSafeInteger(priorSequence) && Number.isSafeInteger(nextSequence)) {
        merged.sequenceStart = Math.min(priorSequence, nextSequence);
        merged.sequenceEnd = Math.max(
          Number(entry.metadata.sequenceEnd ?? priorSequence),
          Number(nextSequence),
        );
      }
      updates.metadata = merged;
    }

    Object.assign(target, updates);
    if (displayed) patchGroupedFeedEntry(target.id, target.text, target.timestamp, updates);
    else publishLanePatch(sessionId);
    bumpStreamingRevision();
    feedStreamTargets.set(targetKey, { sessionId, agentId: entry.agentId, entryId: target.id });
    return;
  }

  const created = displayed
    ? appendDisplayedEntry(sessionId, entry as FeedEntry)
    : appendCachedEntry(sessionId, entry as FeedEntry);
  if (continuesTurn) {
    closedFeedTurns.delete(turnKey);
    feedStreamTargets.set(targetKey, { sessionId, agentId: entry.agentId, entryId: created.id });
  }
}

/** Reasoning clock for one agent in one session. The first call starts it. */
function beginThinking(sessionId: string, agentId: string, timestamp: number): number {
  if (!sessionId) return timestamp;
  const key = feedTurnKey(sessionId, agentId);
  const existing = activeThinkingStartedAt.get(key);
  if (existing !== undefined) return existing;
  activeThinkingStartedAt.set(key, timestamp);
  return timestamp;
}

function getThinkingStart(sessionId: string, agentId: string, fallbackTimestamp: number): number {
  return beginThinking(sessionId, agentId, fallbackTimestamp);
}

function addUserMessage(
  sessionId: string,
  content: string,
  attachments?: Array<{ type: string; data: string; name: string; mimeType?: string }>,
  messageId?: string,
) {
  if (!ownsFeed(sessionId)) return null;
  const userEntry: FeedEntry = {
    id: nextFeedId('user'),
    timestamp: Date.now(),
    type: 'user_message',
    agentId: 'user',
    agentName: 'You',
    glowClass: '',
    text: content,
    metadata: { sessionId, attachments, ...(messageId ? { messageId } : {}) },
  };
  feed.push(userEntry);
  if (feed.length > MAX_FEED_ENTRIES) feed.splice(0, feed.length - MAX_FEED_ENTRIES);
  userSendRevision++;
  feedVersion++;
  rebuildGroupedFeedCache();
  return userEntry.id;
}

/** Remove every ephemeral analyzing thought.
 *
 * A session-history refresh can replace the tracked row while a cancellation
 * is in flight. Filtering by phase as well as the remembered ID makes Stop
 * authoritative even across that race.
 */
function removeAnalyzingThoughtEntries(sessionId: string) {
  if (!sessionId) return;
  // The tracked analyzing row belongs to the displayed lane. Another chat's
  // Stop must not clear it.
  if (isDisplayedLane(sessionId)) {
    const next = withoutAnalyzingThoughts(feed, analyzingThoughtId);
    if (next.length !== feed.length) {
      feed = next;
      feedVersion++;
      rebuildGroupedFeedCache();
    }
    analyzingThoughtId = null;
  }
  const cached = sessionFeedCache.get(sessionId);
  if (cached) {
    const nextCached = withoutAnalyzingThoughts(cached, null);
    if (nextCached.length !== cached.length) {
      sessionFeedCache.set(sessionId, nextCached);
    }
  }
}

function addClientError(sessionId: string, text: string) {
  if (!sessionId) return;
  const clientEntryId = makeClientFeedEntryId();
  const timestamp = Date.now();
  const localPersistence = persistenceForSession(sessionId);
  sessionFeedPersistence.set(sessionId, {
    ...localPersistence,
    entries: [
      ...localPersistence.entries,
      { id: clientEntryId, kind: 'client_error', text, timestamp },
    ],
  });
  addFeedEntryForSession(sessionId, {
    timestamp,
    type: 'error',
    agentId: 'kory-manager',
    agentName: 'Kory',
    glowClass: '',
    text,
    metadata: { sessionId, source: 'client', clientEntryId },
  });
  // Only explicit session-feed errors use this endpoint. Toasts and passive
  // telemetry remain transient by design, so reconnecting does not replay a
  // pile of stale notifications as transcript evidence.
  void apiFetch(apiUrl(`/api/sessions/${sessionId}/feed/client-errors`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: clientEntryId, text }),
  })
    .then(async (response) => {
      const result = await parseJsonResponse<{ ok?: boolean }>(response);
      if (!response.ok || result.ok !== true) {
        throw new Error('The backend did not accept the feed error.');
      }
    })
    .catch((error) => {
      console.warn('Could not persist explicit client feed error:', error);
    });
}

/**
 * Display-side smoothing for compaction progress. The backend already emits
 * monotonic, step-capped values, but a replayed or reordered event (or a
 * stale cached entry) must never move the bar backwards or leap it forward:
 * clamp decreases away, cap rises at 5 points per event, and only a
 * terminal complete phase may show 100. Failed keeps its last value.
 */
function smoothCompactionProgress(
  previous: number | undefined,
  incoming: number | undefined,
  phase: string | undefined,
): number {
  const safePrevious = Number.isFinite(previous) ? (previous as number) : 0;
  if (phase === 'complete') return 100;
  const safeIncoming = Number.isFinite(incoming) ? (incoming as number) : safePrevious;
  const clamped = Math.max(0, Math.min(97, safeIncoming));
  if (clamped <= safePrevious) return Math.min(97, Math.max(0, safePrevious));
  return Math.min(clamped, safePrevious + 5);
}

function upsertCompaction(
  sessionId: string,
  payload: CompactionProgressPayload,
  eventMetadata: Record<string, unknown> = {},
) {
  if (!sessionId) return;
  const displayed = isDisplayedLane(sessionId);
  const lane = laneEntries(sessionId) ?? [];
  const existing = lane.find(
    (entry) => entry.type === 'compaction' && entry.metadata?.compactionId === payload.compactionId,
  );
  const previousProgress =
    typeof existing?.metadata?.progress === 'number'
      ? (existing.metadata.progress as number)
      : undefined;
  const smoothedProgress = smoothCompactionProgress(
    previousProgress,
    payload.progress,
    payload.phase,
  );
  const metadata = {
    ...payload,
    ...eventMetadata,
    progress: smoothedProgress,
  } as unknown as Record<string, unknown>;
  const nextText = (payload.raw ?? payload.summary ?? payload.text ?? payload.message)
    .replace(/\u2014/g, ', ')
    .replace(/\u2013/g, '-');
  if (existing) {
    existing.text = nextText;
    existing.timestamp = Date.now();
    existing.metadata = metadata;
    if (displayed)
      patchGroupedFeedEntry(existing.id, existing.text, existing.timestamp, { metadata });
    bumpStreamingRevision();
    return;
  }
  const visible = decorateEntryForSession(sessionId, {
    id: 'pending-feed-entry',
    timestamp: Date.now(),
    type: 'compaction',
    agentId: 'kory-manager',
    agentName: 'Kory',
    glowClass: 'glow-kory',
    text: nextText,
    isCollapsed: true,
    metadata: { ...metadata, sessionId },
  });
  if (!visible) return;
  if (isDisplayedLane(sessionId)) appendDisplayedEntry(sessionId, visible);
  else appendCachedEntry(sessionId, visible);
}

/** Splice a turn's expansion into a lane in place of the rows it already has.
 *
 * A turn is not an opaque block: another lane (a skill selection, a worker
 * row, a replayed event) can legitimately land in the middle of it. Replacing
 * the old rows as one contiguous block pushed those rows below the whole turn,
 * so a skill selected at 15:30 surfaced under a tool call that ran at 15:51.
 * Re-insert each row at its own chronological position instead. The `floor`
 * keeps the turn's own part order authoritative even when a part carries a
 * later display time (a tool row is stamped at its completion), so a late text
 * delta can never jump above the tool that produced it. */
function spliceTurnRows(lane: FeedEntry[], messageId: string, rows: FeedEntry[]): FeedEntry[] {
  const isTurnRow = (row: FeedEntry) => row.metadata?.turnMessageId === messageId;
  const first = lane.findIndex(isTurnRow);
  if (first < 0) return rows.length > 0 ? [...lane, ...rows] : lane;
  const kept = lane.filter((row) => !isTurnRow(row));
  let floor = 0;
  for (const row of rows) {
    let low = floor;
    let high = kept.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (compareFeedChronology(kept[mid], row) <= 0) low = mid + 1;
      else high = mid;
    }
    kept.splice(low, 0, row);
    floor = low + 1;
  }
  return kept;
}

function rowFingerprint(row: FeedEntry): string {
  return JSON.stringify([row.type, row.text, row.timestamp, row.metadata, row.isCollapsed]);
}

/** Token-streaming fast path. When the turn's rows keep the same ids and kinds
 *  and only the LAST row changed (text grew, token estimate moved), update that
 *  row in place instead of regrouping the whole feed — O(turn) per delta rather
 *  than O(feed). Any structural change (new part, tool result inside a group,
 *  reasoning sealed on an earlier row) returns false and takes the full path. */
function patchLastTurnRowInPlace(lane: FeedEntry[], rows: FeedEntry[]): boolean {
  if (rows.length === 0) return false;
  const start = lane.findIndex((row) => row.id === rows[0].id);
  if (start < 0) return false;
  const end = start + rows.length;
  if (end > lane.length) return false;
  const next = lane[end];
  if (next && next.metadata?.turnMessageId === rows[0].metadata?.turnMessageId) return false;
  for (let i = 0; i < rows.length; i++) {
    const current = lane[start + i];
    if (current.id !== rows[i].id || current.type !== rows[i].type) return false;
    if (current.metadata?.turnCompleted !== rows[i].metadata?.turnCompleted) return false;
    if (i < rows.length - 1 && rowFingerprint(current) !== rowFingerprint(rows[i])) return false;
  }
  const last = rows[rows.length - 1];
  const target = lane[end - 1];
  Object.assign(target, last);
  patchGroupedFeedEntry(target.id, target.text, target.timestamp, last);
  return true;
}

function publishLiveTurn(turn: LiveTurn): void {
  // During the session's replay burst, expanding rows for every folded event
  // re-splices the lane per delta and is superseded by the history projection
  // a moment later. Record the turn and let the burst flush expand it once.
  if (replayQuietTimers.has(turn.sessionId)) {
    let deferred = replayDeferredTurns.get(turn.sessionId);
    if (!deferred) replayDeferredTurns.set(turn.sessionId, (deferred = new Set()));
    deferred.add(liveTurnKey(turn.sessionId, turn.messageId));
    return;
  }
  publishLiveTurnNow(turn);
}

function publishLiveTurnNow(turn: LiveTurn): void {
  const rows = partsToFeedEntries({
    sessionId: turn.sessionId,
    messageId: turn.messageId,
    parts: turn.parts,
    ...MANAGER_TURN_IDENTITY,
    ...(turn.completedAt !== undefined
      ? { turnCompleted: true, turnCompletedAt: turn.completedAt }
      : {}),
  });
  if (isDisplayedLane(turn.sessionId)) {
    if (patchLastTurnRowInPlace(feed, rows)) {
      bumpStreamingRevision();
      return;
    }
    feed = spliceTurnRows(feed, turn.messageId, rows);
    bumpStreamingRevision();
    feedVersion++;
    rebuildGroupedFeedCache();
    return;
  }
  // Background chats get the same rows, written to their cached lane.
  sessionFeedCache.set(
    turn.sessionId,
    spliceTurnRows(sessionFeedCache.get(turn.sessionId) ?? [], turn.messageId, rows),
  );
}

/** Fold one realtime manager event into its turn and re-expand that turn's rows.
 *  Applies to the displayed chat and to background chats alike. Events already
 *  folded (replays, reconnects) and turns already persisted are ignored. */
export function applyManagerTurnEvent(sessionId: string, msg: WSMessage): boolean {
  if (!sessionId) return false;
  const messageId = (msg.payload as { messageId?: unknown } | null)?.messageId;
  if (typeof messageId !== 'string' || !messageId) return false;
  const key = liveTurnKey(sessionId, messageId);
  if (settledTurns.has(key)) return false;
  const event = turnEventFromWSMessage(msg);
  if (!event) return false;
  const epoch = Number.isSafeInteger(msg.epoch) ? Number(msg.epoch) : undefined;
  const sequence = Number.isSafeInteger(msg.sequence) ? Number(msg.sequence) : undefined;

  let turn = liveTurns.get(key);
  if (
    turn &&
    epoch !== undefined &&
    sequence !== undefined &&
    turn.lastEpoch !== undefined &&
    turn.lastSequence !== undefined
  ) {
    const folded =
      epoch < turn.lastEpoch || (epoch === turn.lastEpoch && sequence <= turn.lastSequence);
    if (folded) return false;
  }
  if (!turn) {
    turn = { sessionId, messageId, parts: [], lastTimestamp: msg.timestamp };
    liveTurns.set(key, turn);
  }
  const isNewToolCall =
    event.type === 'tool_call' &&
    !turn.parts.some((part) => part.kind === 'tool' && part.callId === event.callId);
  turn.parts = reduceTurnParts(turn.parts, event);
  turn.lastTimestamp = msg.timestamp;
  if (event.type === 'complete') {
    turn.completedAt = msg.timestamp;
  }
  if (epoch !== undefined && sequence !== undefined) {
    turn.lastEpoch = epoch;
    turn.lastSequence = sequence;
  }
  publishLiveTurn(turn);
  return isNewToolCall;
}

/** A reasoning block of a live manager turn ends when the turn's reasoning is
 *  sealed by the reader's stop, a terminal state or the next action. The turn
 *  is closed with the same timestamp, so the rows and the parts agree. A null
 *  end (local stop) freezes at the last observed server timestamp. */
function sealLiveTurnReasoning(
  sessionId: string,
  agentId: string | undefined,
  endedAt: number | null,
): void {
  if (agentId && agentId !== 'kory-manager') return;
  const prefix = `${sessionId}::`;
  for (const [key, turn] of liveTurns) {
    if (!key.startsWith(prefix)) continue;
    if (!turn.parts.some((part) => part.kind === 'reasoning' && part.endedAt === undefined))
      continue;
    turn.parts = reduceTurnParts(turn.parts, {
      type: 'complete',
      timestamp: endedAt ?? turn.lastTimestamp,
    });
    publishLiveTurn(turn);
  }
}

/** Persisted messages supersede their live turns: the live state is dropped and
 *  the turn is marked settled so late events cannot rebuild it. */
function settleLoadedTurns(sessionId: string, messageIds: Iterable<string>): void {
  for (const messageId of messageIds) {
    const key = liveTurnKey(sessionId, messageId);
    liveTurns.delete(key);
    settledTurns.add(key);
  }
}

/** A live row that the persisted history now represents. Matched by identity only. */
function isRowPersistedIn(entry: FeedEntry, loadedMessageIds: ReadonlySet<string>): boolean {
  const turnMessageId = entry.metadata?.turnMessageId;
  if (typeof turnMessageId === 'string' && loadedMessageIds.has(turnMessageId)) return true;
  const messageId = entry.metadata?.messageId;
  return (
    entry.type === 'user_message' &&
    typeof messageId === 'string' &&
    loadedMessageIds.has(messageId)
  );
}

/** Provider signalled reasoning is over (content started / turn completed):
 * freeze matching live blocks at their server-timestamp duration. */
/** The entry array backing a session lane: the visible feed when the reader is
 *  on that session, otherwise its cached transcript. Mutating the returned
 *  array mutates that lane in place. */
function laneEntries(sessionId: string): FeedEntry[] | null {
  if (!sessionId) return null;
  // The feed lane is selected by feedSessionId. The session store can update
  // one tick later during a switch (and tests intentionally exercise that
  // ordering), but a terminal event for the currently displayed lane must
  // still be allowed to seal its rows.
  if (feedSessionId === sessionId) return feed;
  return sessionFeedCache.get(sessionId) ?? null;
}

/** Seal every still-running reasoning block in a lane at a server timestamp.
 *  `endedAt` is a provider timestamp, never a client clock reading. */
function sealThinkingInLane(
  sessionId: string,
  entries: FeedEntry[],
  agentId: string | undefined,
  endedAt: number,
  measured: boolean,
  stop?: import('@koryphaios/shared').StreamThinkingStopPayload,
): boolean {
  let changed = false;
  for (const e of entries) {
    if (e.type !== 'thinking' || e.thinkingFinalized) continue;
    // A measured seal of a live manager turn goes through its parts
    // (sealLiveTurnReasoning), so the rows cannot disagree with them. An
    // unmeasured freeze (leaving the chat) is display-only and re-expands from
    // the parts when the turn next emits.
    if (measured && typeof e.metadata?.turnMessageId === 'string') continue;
    if (agentId && e.agentId !== agentId) continue;
    if (measured) {
      const startedAt =
        e.thinkingStartedAt ?? activeThinkingStartedAt.get(feedTurnKey(sessionId, e.agentId));
      // A block that streamed more than one delta already carries its duration
      // up to the last reasoning token (resumeThinkingTiming). Sealing must not
      // extend it to this later action: a CLI reports a tool only after running
      // it. Only a block with no recorded token duration falls back to the seal.
      if (startedAt !== undefined)
        e.durationMs ??= frozenThinkingDuration(undefined, startedAt, endedAt);
    } else {
      // Leaving the chat: the start timestamp's origin is no longer visible, so
      // freeze at the last server timestamp observed rather than differencing
      // a client clock against a server start.
      e.durationMs = e.durationMs ?? 0;
    }
    if (stop) applyReasoningStopEvidence(e, stop);
    e.thinkingFinalized = true;
    changed = true;
  }
  return changed;
}

/** Provider signalled reasoning is over (content started / turn completed):
 *  freeze matching live blocks at their server-timestamp duration. A null
 *  timestamp is used for a local stop acknowledgement: without a server end
 *  timestamp it is safer to freeze at the last observed server duration than
 *  to subtract a server timestamp from the browser clock.
 *
 *  `sessionId` names the lane the turn belongs to, which is NOT necessarily the
 *  one the reader is looking at: a run that completes in the background must
 *  still seal its own transcript instead of the reader's current chat. */
function finalizeThinking(
  sessionId: string,
  agentId?: string,
  endedAt: number | null = Date.now(),
  stop?: import('@koryphaios/shared').StreamThinkingStopPayload,
) {
  if (!sessionId) return;
  sealLiveTurnReasoning(sessionId, agentId, endedAt);
  const entries = laneEntries(sessionId);
  if (!entries) return;
  // `endedAt` is always a provider timestamp here, so a background lane still
  // measures its own block against its own start — never the reader's clock.
  const changed = sealThinkingInLane(
    sessionId,
    entries,
    agentId,
    endedAt ?? 0,
    endedAt !== null,
    stop,
  );
  if (agentId) {
    activeThinkingStartedAt.delete(feedTurnKey(sessionId, agentId));
  } else {
    clearThinkingClocksForSession(sessionId);
  }
  if (!changed) return;
  if (!isDisplayedLane(sessionId)) publishLanePatch(sessionId);
  if (ownsFeed(sessionId)) {
    feed = [...feed];
    feedVersion++;
    rebuildGroupedFeedCache();
  }
}

function recordReasoningUsage(
  sessionId: string,
  usage: import('@koryphaios/shared').StreamThinkingUsagePayload,
): boolean {
  const entries = laneEntries(sessionId);
  if (!entries || !applyReasoningUsageToRows(entries, usage)) return false;
  if (!isDisplayedLane(sessionId)) publishLanePatch(sessionId);
  if (ownsFeed(sessionId)) {
    feed = [...feed];
    feedVersion++;
    rebuildGroupedFeedCache();
  }
  return true;
}

/** Close the rows an agent's current turn may still append to, so the next
 *  delta opens a new item instead of continuing a finished answer. Mirrors
 *  closeAgentThreadTurn in the agent drilldown. */
function closeStreamTurn(sessionId: string, agentId?: string) {
  if (!sessionId) return;
  if (!agentId) {
    const closedAgents = new Set<string>();
    for (const [key, target] of [...feedStreamTargets]) {
      if (target.sessionId !== sessionId) continue;
      feedStreamTargets.delete(key);
      closedAgents.add(target.agentId);
    }
    for (const closedAgent of closedAgents) {
      closedFeedTurns.add(feedTurnKey(sessionId, closedAgent));
    }
    return;
  }
  for (const [key, target] of [...feedStreamTargets]) {
    if (target.sessionId !== sessionId) continue;
    if (target.agentId !== agentId) continue;
    feedStreamTargets.delete(key);
  }
  if (sessionId) closedFeedTurns.add(feedTurnKey(sessionId, agentId));
}

/** Turn the live "running" tool card into its completed result card in place.
 *  Returns true when a live row was completed, or when the result was already
 *  recorded, so the caller can skip appending a duplicate output row. */
function completeToolCall(
  sessionId: string,
  callId: string,
  resultText: string,
  toolResult: Record<string, unknown>,
  timestamp: number,
  eventMetadata: Record<string, unknown> = {},
  agentId?: string,
): boolean {
  if (!sessionId) return false;
  const entries = laneEntries(sessionId) ?? [];
  const target = entries.findLast(
    (candidate) =>
      candidate.type === 'tool_call' &&
      (!agentId || candidate.agentId === agentId) &&
      (candidate.metadata as { toolCall?: { id?: string } } | undefined)?.toolCall?.id === callId,
  );
  if (target) {
    target.type = 'tool_result';
    target.text = resultText;
    target.timestamp = timestamp;
    target.metadata = {
      ...target.metadata,
      ...eventMetadata,
      // Keep the card anchored where the command started across history merges.
      ...(Number.isSafeInteger(target.metadata?.sequenceStart) && {
        sequenceStart: target.metadata?.sequenceStart,
      }),
      toolResult,
    };
    if (!isDisplayedLane(sessionId)) publishLanePatch(sessionId);
    if (ownsFeed(sessionId)) {
      bumpStreamingRevision();
      feedVersion++;
      rebuildGroupedFeedCache();
    }
    return true;
  }
  return entries.some(
    (candidate) =>
      candidate.type === 'tool_result' &&
      (!agentId || candidate.agentId === agentId) &&
      (candidate.metadata as { toolResult?: { callId?: string } } | undefined)?.toolResult
        ?.callId === callId,
  );
}

/** A tool starts before its JSON input is completely streamed. Patch that
 * existing card once the backend has the final arguments rather than adding a
 * second, duplicate "Calling tool" row. */
function updateToolCall(
  sessionId: string,
  toolCall: { id: string; name: string; input: Record<string, unknown> },
  timestamp: number,
  agentId?: string,
) {
  if (!sessionId) return false;
  const entry = laneEntries(sessionId)?.findLast(
    (candidate) =>
      (candidate.type === 'tool_call' || candidate.type === 'tool_result') &&
      (!agentId || candidate.agentId === agentId) &&
      ((candidate.metadata?.toolCall as { id?: string } | undefined)?.id ??
        (candidate.metadata?.toolResult as { callId?: string } | undefined)?.callId) ===
        toolCall.id,
  );
  if (!entry) return false;
  // A replayed start (or late final arguments) must not resurrect finished work.
  if (entry.type === 'tool_result' && !Object.keys(toolCall.input).length) return true;
  if (entry.type === 'tool_call') entry.timestamp = timestamp;
  entry.metadata = { ...entry.metadata, toolCall };
  if (!isDisplayedLane(sessionId)) publishLanePatch(sessionId);
  if (ownsFeed(sessionId)) {
    patchGroupedFeedEntry(entry.id, entry.text, entry.timestamp, { metadata: entry.metadata });
    bumpStreamingRevision();
  }
  return true;
}

/** Input of the live `tool_call` row a result belongs to, so the result can
 * show both the command and its output. */
function findToolCallInput(
  sessionId: string,
  callId: string,
): { id: string; name: string; input: Record<string, unknown> } | undefined {
  if (!sessionId || !callId) return undefined;
  const entry = (laneEntries(sessionId) ?? []).findLast(
    (candidate) =>
      candidate.type === 'tool_call' &&
      (candidate.metadata as { toolCall?: { id?: string } } | undefined)?.toolCall?.id === callId,
  );
  return (
    entry?.metadata as
      { toolCall?: { id: string; name: string; input: Record<string, unknown> } } | undefined
  )?.toolCall;
}

/** Update an already-rendered row without changing its durable source. */
function setEntryVisibility(
  sessionId: string,
  id: string,
  patch: { userHidden?: boolean; agentHidden?: boolean },
) {
  if (!sessionId) return;
  const lane = laneEntries(sessionId);
  if (!lane) return;
  const patchEntries = (entries: readonly FeedEntry[]): boolean => {
    let changed = false;
    for (const entry of entries) {
      if (entry.id === id) {
        if (patch.userHidden !== undefined) entry.userHidden = patch.userHidden;
        if (patch.agentHidden !== undefined) entry.agentHidden = patch.agentHidden;
        changed = true;
      }
      if (entry.entries && patchEntries(entry.entries)) changed = true;
    }
    return changed;
  };
  if (!patchEntries(lane)) return;
  if (!isDisplayedLane(sessionId)) return publishLanePatch(sessionId);
  feed = [...feed];
  feedVersion++;
  rebuildGroupedFeedCache();
}

/** Attach the authoritative message identity once an optimistic send commits.
 *
 * The backend creates the message before it accepts the turn.  Carrying that
 * ID back to the optimistic row closes the interval where a Hide/Delete would
 * otherwise have no durable replay target.
 */
function bindMessageIdentity(sessionId: string, entryId: string, messageId: string): void {
  if (!sessionId || !entryId || !messageId) return;
  const hasOtherRowWithMessageId = (entries: readonly FeedEntry[]): boolean =>
    entries.some(
      (entry) =>
        (entry.id !== entryId && entry.metadata?.messageId === messageId) ||
        (entry.entries ? hasOtherRowWithMessageId(entry.entries) : false),
    );
  const patchEntries = (
    entries: readonly FeedEntry[],
    alreadyPersisted: boolean,
  ): { entries: FeedEntry[]; changed: boolean } => {
    let changed = false;
    const next: FeedEntry[] = [];
    for (const entry of entries) {
      if (entry.id === entryId && alreadyPersisted) {
        // History already loaded the authoritative row while the POST was in
        // flight (e.g. a steer interrupting the prior turn); drop the duplicate
        // optimistic row by identity.
        changed = true;
        continue;
      }
      const nested = entry.entries ? patchEntries(entry.entries, alreadyPersisted) : undefined;
      if (entry.id !== entryId && !nested?.changed) {
        next.push(entry);
        continue;
      }
      changed = true;
      next.push({
        ...entry,
        ...(entry.id === entryId ? { metadata: { ...entry.metadata, sessionId, messageId } } : {}),
        ...(nested ? { entries: nested.entries } : {}),
      });
    }
    return { entries: next, changed };
  };

  if (isDisplayedLane(sessionId)) {
    const patched = patchEntries(feed, hasOtherRowWithMessageId(feed));
    if (patched.changed) {
      feed = patched.entries;
      feedVersion++;
      rebuildGroupedFeedCache();
    }
  }
  const cached = sessionFeedCache.get(sessionId);
  if (cached) {
    const patched = patchEntries(cached, hasOtherRowWithMessageId(cached));
    if (patched.changed) sessionFeedCache.set(sessionId, patched.entries);
  }
}

function commitFeedVisibility(
  sessionId: string,
  targetKeys: readonly string[],
  visibility: FeedTombstoneVisibility | 'visible',
): void {
  const targets = [...new Set(targetKeys)];
  if (!sessionId || targets.length === 0) return;
  const current = persistenceForSession(sessionId);
  const tombstones = new Map<string, FeedTombstoneVisibility>(
    current.tombstones.map((record) => [record.targetKey, record.visibility]),
  );
  for (const targetKey of targets) {
    if (visibility === 'visible') tombstones.delete(targetKey);
    else tombstones.set(targetKey, visibility);
  }
  sessionFeedPersistence.set(sessionId, {
    ...current,
    tombstones: [...tombstones.entries()].map(([targetKey, nextVisibility]) => ({
      targetKey,
      visibility: nextVisibility,
    })),
  });
  applyDurableVisibilityToSession(sessionId);
}

async function persistFeedVisibility(
  sessionId: string,
  targetKeys: readonly string[],
  visibility: FeedTombstoneVisibility | 'visible',
  options: { applyLocal?: boolean } = {},
): Promise<void> {
  const targets = [...new Set(targetKeys)];
  if (!sessionId || targets.length === 0) return;
  // A collapsed operational group can contain more children than the API's
  // bounded mutation payload. Send exact-key batches; the UI does not update
  // its local tombstone map unless every batch was accepted.
  for (let offset = 0; offset < targets.length; offset += MAX_FEED_VISIBILITY_TARGETS_PER_REQUEST) {
    const batch = targets.slice(offset, offset + MAX_FEED_VISIBILITY_TARGETS_PER_REQUEST);
    const response = await apiFetch(apiUrl(`/api/sessions/${sessionId}/feed/visibility`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targets: batch, visibility }),
    });
    const result = await parseJsonResponse<{ ok?: boolean; error?: string }>(response);
    if (!response.ok || result.ok !== true) {
      throw new Error(result.error || `Feed visibility update failed (${response.status}).`);
    }
  }

  if (options.applyLocal !== false) commitFeedVisibility(sessionId, targets, visibility);
}

/** Put a failed two-step message deletion back into its exact prior view state.
 *
 * Message storage and the immutable event log are separate authorities. We
 * install a view tombstone first so an ordered replay cannot resurrect the
 * message between deletion and the next history projection; if deletion is
 * refused, restore the previous per-key states rather than assuming visible.
 */
async function restoreFeedVisibility(
  sessionId: string,
  targetKeys: readonly string[],
  previous: ReadonlyMap<string, FeedTombstoneVisibility>,
): Promise<void> {
  const grouped = new Map<FeedTombstoneVisibility | 'visible', string[]>();
  for (const targetKey of targetKeys) {
    const visibility = previous.get(targetKey) ?? 'visible';
    const group = grouped.get(visibility) ?? [];
    group.push(targetKey);
    grouped.set(visibility, group);
  }
  for (const [visibility, keys] of grouped) {
    await persistFeedVisibility(sessionId, keys, visibility);
  }
}

/** Hide/show a rendered feed row with a durable replay identity when present. */
async function setUserEntryVisibility(entry: FeedEntry, hidden: boolean): Promise<boolean> {
  const sessionId = entrySessionId(entry);
  const targetKeys = feedTargetKeysForEntry(entry);
  if (sessionId && entry.type === 'user_message' && targetKeys.length === 0) {
    throw new Error('This message is still being saved. Try again once the send completes.');
  }
  if (!sessionId || targetKeys.length === 0) {
    // A truly local, unsequenced row has no future replay source. Keep the
    // useful immediate behavior without pretending it was made durable.
    setEntryVisibility(feedSessionId, entry.id, { userHidden: hidden });
    return true;
  }
  await persistFeedVisibility(sessionId, targetKeys, hidden ? 'hidden' : 'visible');
  return true;
}

function removeEntries(sessionId: string, ids: Set<string>) {
  if (!sessionId || ids.size === 0) return;
  if (!isDisplayedLane(sessionId)) {
    const cached = sessionFeedCache.get(sessionId);
    if (cached)
      sessionFeedCache.set(
        sessionId,
        cached.filter((e) => !ids.has(e.id)),
      );
    return;
  }
  feed = feed.filter((e) => !ids.has(e.id));
  feedVersion++;
  rebuildGroupedFeedCache();
}

/**
 * Delete a message from its authoritative store, or install a durable
 * view-tombstone for immutable operational evidence. This avoids rewriting an
 * ordered event log just because a user no longer wants to see one card.
 */
async function deleteEntry(entry: FeedEntry, selectedMessageId?: string): Promise<boolean> {
  const isToolRow =
    entry.type === 'tool_call' || entry.type === 'tool_result' || entry.type === 'tool_group';
  // A tool row is one part of a parent assistant message. Deleting it must
  // tombstone the row, never delete the whole message that contains it.
  const messageId = isToolRow
    ? undefined
    : (selectedMessageId ?? (entry.metadata?.messageId as string | undefined));
  const sessionId = entrySessionId(entry);
  if (messageId && sessionId) {
    // A persisted chat row can also carry the exact ordered-event range that
    // produced it. Tombstone both identities before deleting the message so a
    // reconnect/reload never rebuilds the answer from the immutable replay
    // lane after its message row is gone.
    const targetKeys = feedTargetKeysForEntry(entry);
    const previousVisibility = new Map<string, FeedTombstoneVisibility>(
      persistenceForSession(sessionId).tombstones.map((record) => [
        record.targetKey,
        record.visibility,
      ]),
    );
    let messageDeleted = false;
    try {
      if (targetKeys.length > 0) {
        await persistFeedVisibility(sessionId, targetKeys, 'deleted', { applyLocal: false });
      }
      const response = await apiFetch(apiUrl(`/api/messages/${sessionId}/${messageId}`), {
        method: 'DELETE',
      });
      const result = await parseJsonResponse<{ ok?: boolean; error?: string }>(response);
      if (!response.ok || result.ok !== true) {
        throw new Error(result.error || `Message deletion failed (${response.status}).`);
      }
      messageDeleted = true;

      // Only establish a local race tombstone after durable deletion succeeds.
      // Then reload the authoritative projection once; never make a failed
      // request look successful by merely removing the row in this window.
      if (targetKeys.length > 0) commitFeedVisibility(sessionId, targetKeys, 'deleted');
      deletedMessageIds.add(messageId);
      const messages = await sessionStore.fetchMessages(sessionId);
      if (!(await loadSessionMessages(sessionId, messages))) {
        throw new Error('The message was deleted, but refreshed chat history could not be shown.');
      }
      return true;
    } catch (err) {
      // Once the message store accepted deletion, keep the ordered-event
      // tombstone even if the follow-up projection fails. Restoring it here
      // would make an immutable replay resurrect a message that no longer
      // exists in the authoritative history.
      if (!messageDeleted && targetKeys.length > 0) {
        try {
          await restoreFeedVisibility(sessionId, targetKeys, previousVisibility);
        } catch (restoreError) {
          console.warn(
            'Failed to restore feed visibility after rejected message deletion:',
            restoreError,
          );
        }
      }
      console.error('Failed to delete message on backend:', err);
      throw err;
    }
  }
  const targetKeys = feedTargetKeysForEntry(entry);
  if (sessionId && entry.type === 'user_message' && targetKeys.length === 0) {
    throw new Error('This message is still being saved. Try again once the send completes.');
  }
  if (sessionId && targetKeys.length > 0) {
    await persistFeedVisibility(sessionId, targetKeys, 'deleted');
  } else {
    // Unsequenced ephemeral rows have no replay identity. They can only be
    // removed from the current live view and are never advertised as durable.
    removeEntries(feedSessionId, new Set([entry.id]));
  }
  return true;
}

function removeContentEntriesForAgent(sessionId: string, agentId: string) {
  if (!sessionId) return;
  const lane = laneEntries(sessionId) ?? [];
  const entriesToRemove = new Set<string>();
  for (let i = lane.length - 1; i >= 0; i--) {
    const entry = lane[i];
    if (entry?.type === 'user_message') break;
    if (entry?.agentId === agentId && entry?.type === 'content') {
      entriesToRemove.add(entry.id);
    } else if (entry?.type !== 'content' && entry?.type !== 'thinking') {
      break;
    }
  }
  if (entriesToRemove.size > 0) {
    removeEntries(sessionId, entriesToRemove);
  }
}

function discardThreadDraft(sessionId: string, agentId: string, threadEntryId: string) {
  const lane = laneEntries(sessionId) ?? [];
  const ids = new Set(
    lane.filter((row) => isLiveThreadDraft(row, agentId, threadEntryId)).map(({ id }) => id),
  );
  if (ids.size > 0) removeEntries(sessionId, ids);
}

/** Empty the displayed transcript for one session and forget that session's
 *  reasoning clocks. Other sessions' clocks and cached lanes are untouched. */
function clearFeed(sessionId: string) {
  if (!sessionId) return;
  clearThinkingClocksForSession(sessionId);
  if (!isDisplayedLane(sessionId)) {
    sessionFeedCache.delete(sessionId);
    return;
  }
  feed = [];
  feedTransitionBaseIds.clear();
  feedVersion++;
  resetStreamingRevision();
  analyzingThoughtId = null;
  rebuildGroupedFeedNow();
}

/** Drop the visible and cached transcript after an authoritative conversation
 * rewrite. The subsequent history load rebuilds persisted chat and the current
 * event epoch; retaining the prior operational lane would resurrect errors and
 * tool rows from the discarded branch. */
function resetSessionFeed(sessionId: string): number {
  sessionFeedCache.delete(sessionId);
  forgetLiveTurnsForSession(sessionId);
  dropReplayStateForSession(sessionId);
  if (feedSessionId !== sessionId) return feedTransitionGeneration;
  // Invalidate any history request that began on the discarded branch. The
  // rewrite handler starts a fresh generation after this reset.
  feedTransitionGeneration++;
  feed = [];
  beginSessionLoad(sessionId);
  feedTransitionBaseIds.clear();
  resetStreamingRevision();
  analyzingThoughtId = null;
  clearThinkingClocksForSession(sessionId);
  feedVersion++;
  rebuildGroupedFeedNow();
  return feedTransitionGeneration;
}

/** Drop every trace of a chat that no longer exists. The visible lane is only
 *  cleared while that chat still owns it — a replacement chat is activated
 *  separately — and no loading state is left behind, because nothing will
 *  rebuild this one. */
function clearSessionFeedState(sessionId: string): void {
  const sessionAgentIds = new Set<string>();
  const rememberEntryAgents = (entries: readonly FeedEntry[]) => {
    for (const entry of entries) {
      if (entry.agentId) sessionAgentIds.add(entry.agentId);
      if (entry.entries) rememberEntryAgents(entry.entries);
    }
  };
  const cached = sessionFeedCache.get(sessionId);
  if (cached) rememberEntryAgents(cached);
  if (feedSessionId === sessionId) rememberEntryAgents(feed);
  sessionFeedCache.delete(sessionId);
  forgetLiveTurnsForSession(sessionId);
  sessionMessageHistory.delete(sessionId);
  olderMessagesBySession.delete(sessionId);
  oldestMessageCursorBySession.delete(sessionId);
  sessionFeedPersistence.delete(sessionId);
  feedPersistenceLoads.delete(sessionId);
  for (const [key, target] of [...feedStreamTargets]) {
    if (target.sessionId === sessionId) {
      sessionAgentIds.add(target.agentId);
      feedStreamTargets.delete(key);
    }
  }
  for (const key of [...closedFeedTurns]) {
    if (key.startsWith(`${sessionId}::`)) closedFeedTurns.delete(key);
  }
  clearThinkingClocksForSession(sessionId);
  dropReplayStateForSession(sessionId);
  if (loadingOlderSessionId === sessionId) loadingOlderSessionId = '';
}

function forgetSessionFeed(sessionId: string): void {
  sessionRemovalGeneration++;
  clearSessionFeedState(sessionId);
  if (feedSessionId !== sessionId) return;
  // Invalidate a history request that began against the deleted chat, so its
  // response cannot repopulate the lane after the switch.
  feedTransitionGeneration++;
  feed = [];
  loadingSessionId = '';
  feedTransitionBaseIds = new Set();
  resetStreamingRevision();
  analyzingThoughtId = null;
  clearThinkingClocksForSession(sessionId);
  deletedMessageIds.clear();
  feedVersion++;
  rebuildGroupedFeedNow();
}

onSessionRemoved(forgetSessionFeed);
onSessionsRemoved((sessionIds) => {
  sessionRemovalGeneration++;
  for (const sessionId of sessionIds) clearSessionFeedState(sessionId);
  if (!feedSessionId || !sessionIds.has(feedSessionId)) return;
  feedTransitionGeneration++;
  feed = [];
  loadingSessionId = '';
  feedTransitionBaseIds = new Set();
  resetStreamingRevision();
  analyzingThoughtId = null;
  deletedMessageIds.clear();
  feedVersion++;
  rebuildGroupedFeedNow();
});

function isDuplicateError(sessionId: string, text: string, timestamp: number): boolean {
  const lane = laneEntries(sessionId) ?? [];
  const last = lane.length > 0 ? lane[lane.length - 1] : null;
  const delta = last ? timestamp - last.timestamp : -1;
  return !!(last?.type === 'error' && last.text === text && delta >= 0 && delta < 3_000);
}

// ─── Grouped Feed (for virtual list) ─────────────────────────────────────────

/** Archive labels are `<tool> <JSON input>` clipped to 140 chars; only a
 * label that still parses is trustworthy enough to show as the command. */
function parseArchivedToolInput(summary: string): Record<string, unknown> | undefined {
  const trimmed = summary.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.keys(parsed).length
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function getToolName(entry: FeedEntry): string {
  const metadata = entry.metadata as
    { toolCall?: { name?: string }; toolResult?: { name?: string } } | undefined;
  return normalizeNativeToolName(
    normalizeToolName(metadata?.toolCall?.name ?? metadata?.toolResult?.name ?? ''),
  );
}

export function getGroupedEntries(entries: FeedEntry[]): FeedEntry[] {
  const result: FeedEntry[] = [];
  const seenIds = new Set<string>();
  let currentGroup: FeedEntry | null = null;
  let agentGroup: FeedEntry | null = null;

  for (const entry of entries) {
    // Defensive dedup: if the feed array somehow contains two entries
    // with the same id (e.g. a reload race that bypasses the merge
    // dedup), skip the duplicate instead of crashing Svelte's keyed
    // each block with `each_key_duplicate`.
    if (seenIds.has(entry.id)) continue;
    seenIds.add(entry.id);
    // Only an actual `agent.spawned` worker may be rendered as a sub-agent.
    // Provider names, stale IDs, and ordinary manager errors must never gain
    // worker UI merely because their id differs from `kory-manager`.
    const isSubAgent = entry.metadata?.isSubAgent === true && entry.type !== 'user_message';
    if (isSubAgent) {
      currentGroup = null;
      if (agentGroup && agentGroup.agentId === entry.agentId) {
        agentGroup.entries!.push(entry);
        // The group stays where its first step landed. Moving its timestamp to
        // the newest child left the row showing 15:51 above another row that
        // happened at 15:40.
        agentGroup.text = `${entry.agentName} — ${agentGroup.entries!.length} steps`;
        agentGroup.userHidden = agentGroup.entries!.every((child) => child.userHidden === true);
        agentGroup.agentHidden = agentGroup.entries!.every((child) => child.agentHidden === true);
      } else {
        const domain =
          (entry.metadata?.domain as string | undefined) ?? glowToDomain(entry.glowClass);
        agentGroup = {
          id: `agent-group-${entry.id}`,
          timestamp: entry.timestamp,
          type: 'agent_group',
          agentId: entry.agentId,
          agentName: entry.agentName,
          glowClass: entry.glowClass,
          text: `${entry.agentName} — 1 step`,
          entries: [entry],
          isCollapsed: true,
          userHidden: entry.userHidden,
          agentHidden: entry.agentHidden,
          metadata: { domain },
        };
        result.push(agentGroup);
      }
      continue;
    }
    agentGroup = null;
    const toolName = getToolName(entry);
    const isEphemeral =
      (entry.type === 'tool_call' || entry.type === 'tool_result') &&
      EPHEMERAL_TOOLS.has(toolName) &&
      !toolPresentation(entry).failed;

    if (isEphemeral) {
      if (currentGroup && currentGroup.agentId === entry.agentId) {
        currentGroup.entries!.push(entry);
        // Keep the group anchored at the time its first operation happened.
        currentGroup.userHidden = currentGroup.entries!.every((child) => child.userHidden === true);
        currentGroup.agentHidden = currentGroup.entries!.every(
          (child) => child.agentHidden === true,
        );

        const toolNames = new Set(currentGroup.entries!.map(getToolName).filter(Boolean));
        const count = currentGroup.entries!.length;
        currentGroup.text = `Explored codebase (${count} operation${count !== 1 ? 's' : ''}: ${Array.from(toolNames).join(', ')})`;
      } else {
        currentGroup = {
          id: `group-${entry.id}`,
          timestamp: entry.timestamp,
          type: 'tool_group',
          agentId: entry.agentId,
          agentName: entry.agentName,
          glowClass: entry.glowClass,
          text: `Analyzing codebase...`,
          entries: [entry],
          isCollapsed: true,
          userHidden: entry.userHidden,
          agentHidden: entry.agentHidden,
        };
        result.push(currentGroup);
      }
    } else {
      currentGroup = null;
      result.push(entry);
    }
  }
  return result;
}

// ─── Session Loading ─────────────────────────────────────────────────────────

/** Persisted turns are complete, including older rows with an open reasoning part. */
function persistedTurnParts(message: DisplayMessage): TranscriptPart[] | null {
  if (message.role !== 'assistant' || !message.parts || message.parts.length === 0) return null;
  return reduceTurnParts(message.parts, { type: 'complete', timestamp: message.createdAt });
}

/** Time windows (previous message, assistant message] of assistant turns that
 *  have persisted tool parts. Archived tool rows inside a window duplicate parts. */
function turnPartsWindows(
  messages: readonly DisplayMessage[],
): Array<{ from: number; to: number }> {
  const sorted = [...messages].sort((a, b) => a.createdAt - b.createdAt);
  const windows: Array<{ from: number; to: number }> = [];
  sorted.forEach((message, index) => {
    if (message.role !== 'assistant' || !message.parts?.some((part) => part.kind === 'tool'))
      return;
    const previous = sorted[index - 1];
    // Without a loaded predecessor the turn's start is unknown; keep its archive rows.
    if (!previous) return;
    windows.push({ from: previous.createdAt, to: message.createdAt });
  });
  return windows;
}

type SessionLoadOptions = {
  generation?: number;
  signal?: AbortSignal;
  /** Older-page hydration only needs to rebuild text; do not refetch the
   * expensive enrichment lanes that were already loaded for this session. */
  loadAncillary?: boolean;
  /** The token that owns the loading surface for this load. Set by
   *  `loadSessionMessages`; the impl uses it to release the surface at the text
   *  commit without letting a superseded load clear a newer one's spinner. */
  loadToken?: number;
  onUsage?: (
    usage: {
      used: number;
      max: number;
      contextKnown: boolean;
      provider?: string;
      model?: string;
      cachedInputTokens?: number;
      breakdown?: ContextBreakdown;
    } | null,
  ) => void;
};

/**
 * Own the chat loading surface for the open, but only until its text is
 * readable.
 *
 * The text page commits first and the archived tool rows join a moment later.
 * Holding the surface for that second commit made opening a chat sit behind a
 * spinner for the length of the enrichment lanes (bounded at three seconds),
 * which is what a reader experiences as "loading takes ages and then it is
 * already scrolled". The text page is the chat; enrichment is merged after the
 * reveal, with autoscroll suspended so it cannot move the reader.
 */
async function loadSessionMessages(
  sessionId: string,
  messages: DisplayMessage[],
  options: SessionLoadOptions = {},
): Promise<boolean> {
  // A full load owns the reveal. Two refreshes can overlap (a timeline
  // rewrite racing the normal history fetch); only the newest may drop the
  // spinner, or the older one reveals a half-merged transcript.
  const loadToken = options.loadAncillary === false ? sessionLoadToken : ++sessionLoadToken;
  try {
    return await loadSessionMessagesImpl(sessionId, messages, { ...options, loadToken });
  } finally {
    // Older-page hydration is a background append, not a session open. It
    // must neither release nor take ownership of the loading surface.
    if (options.loadAncillary !== false) endSessionLoad(loadToken, sessionId);
  }
}

// Shared display projection for the main transcript and a read-only side chat.
function projectMessageRows(
  sessionId: string,
  messages: DisplayMessage[],
  boundary: MessageDisplayBoundary,
): FeedEntry[] {
  const variantsByGroup = new Map<string, DisplayMessage[]>();
  for (const message of messages) {
    if (!message.variantGroupId) continue;
    const variants = variantsByGroup.get(message.variantGroupId) ?? [];
    variants.push(message);
    variantsByGroup.set(message.variantGroupId, variants);
  }
  const variantChoices = new Map(
    [...variantsByGroup.entries()].map(([groupId, variants]) => [
      groupId,
      chooseVariantRepresentative(variants, boundary),
    ]),
  );
  const displayMessages = messages.filter(
    (message) =>
      !message.variantGroupId ||
      variantChoices.get(message.variantGroupId)?.representative.id === message.id,
  );

  return displayMessages.flatMap((m): FeedEntry[] => {
    const isCompaction = m.role === 'system' && m.content.startsWith('[KORY_COMPACTION]');
    const variantChoice = m.variantGroupId ? variantChoices.get(m.variantGroupId) : undefined;
    const legacyRow: FeedEntry = {
      id: `hist-${m.id}`,
      timestamp: m.createdAt,
      // System rows are plain markers ("Stopped by user.") — not Kory speech.
      type: isCompaction
        ? ('compaction' as const)
        : m.role === 'user'
          ? ('user_message' as const)
          : m.role === 'system'
            ? ('system' as const)
            : ('content' as const),
      agentId: isCompaction
        ? 'kory-manager'
        : m.role === 'user'
          ? 'user'
          : m.role === 'system'
            ? 'system'
            : 'kory-manager',
      agentName: isCompaction
        ? 'Kory'
        : m.role === 'user'
          ? 'You'
          : m.role === 'system'
            ? ''
            : 'Kory',
      glowClass: isCompaction
        ? 'glow-kory'
        : m.role === 'user' || m.role === 'system'
          ? ''
          : 'glow-kory',
      text: isCompaction
        ? m.content
            .replace(/^\[KORY_COMPACTION\]\n?/, '')
            .replace(/\u2014/g, ', ')
            .replace(/\u2013/g, '-')
        : m.content,
      isCollapsed: isCompaction,
      metadata: {
        sessionId,
        model: m.model,
        provider: m.provider,
        cost: m.cost,
        ...(m.importedUsage ? { importedUsage: m.importedUsage } : {}),
        messageId: m.id,
        variantGroupId: m.variantGroupId,
        activeVariantId: variantChoice?.activeVariantId,
        variantIdentityAuthoritative: variantChoice?.authoritative ?? boundary.authoritative,
        activeMessageId: boundary.activeMessageId,
        conversationRevision: boundary.conversationRevision,
        providerConversationRevision: boundary.providerConversationRevision,
        responseVariants: m.variantGroupId
          ? (variantChoice?.variants ?? []).map((variant) => ({
              id: variant.id,
              content: variant.content,
              model: variant.model,
              provider: variant.provider,
              index: variant.variantIndex ?? 0,
              attachments: variant.attachments,
              isActive: variant.id === variantChoice?.activeVariantId,
            }))
          : [
              {
                id: m.id,
                content: m.content,
                model: m.model,
                provider: m.provider,
                index: 0,
                attachments: m.attachments,
                isActive: m.isActive === true,
              },
            ],
        attachments: m.attachments,
        ...(isCompaction
          ? {
              compactionId: m.id.replace(/^compact-/, ''),
              phase: 'complete',
              progress: 100,
              message: 'Compaction complete',
            }
          : m.role === 'assistant'
            ? {
                turnCompleted: true,
                turnCompletedAt: m.createdAt,
              }
            : {}),
      },
      ghostHash: undefined,
      // Display data, not ordering: the source recorded no time for this row.
      ...(m.timeUnknown ? { timeUnknown: true as const } : {}),
    };
    const parts = persistedTurnParts(m);
    if (!parts) return [legacyRow];
    return partsToFeedEntries({
      sessionId,
      messageId: m.id,
      parts,
      ...MANAGER_TURN_IDENTITY,
      messageMetadata: legacyRow.metadata,
      timeUnknown: m.timeUnknown === true,
      turnCompleted: true,
      turnCompletedAt: m.createdAt,
    });
  });
}

/** Project a history page once. No activation, replay, or mutation of the
 * main reader's timeline. Live rows are superseded only by durable identity. */
function sessionReader(sessionId: string, messages: DisplayMessage[]) {
  const ids = new Set(messages.map((message) => message.id));
  const history = projectMessageRows(sessionId, messages, displayBoundary(messages));
  return (): readonly FeedEntry[] => {
    if (!sessionId) return [];
    if (isDisplayedLane(sessionId)) return feed;
    const live = backgroundLanes.get(sessionId)?.rows ?? [];
    const errors = persistedClientErrorEntries(sessionId);
    const errorIds = new Set(errors.map((entry) => entry.metadata?.clientEntryId));
    const tail = live.filter(
      (entry) => !isRowPersistedIn(entry, ids) && !errorIds.has(entry.metadata?.clientEntryId),
    );
    return visibleEntriesForSession(
      sessionId,
      mergeFeedTimeline(
        history,
        errors,
        omitPersistedStopMarkers(history, withoutAnalyzingThoughts(tail, null)),
      ),
    );
  };
}

function displayBoundary(messages: DisplayMessage[]): MessageDisplayBoundary {
  return (
    sessionStore.getMessageDisplayBoundary?.(messages) ?? {
      activeMessageId: null,
      conversationRevision: null,
      providerConversationRevision: null,
      authoritative: false,
    }
  );
}

async function loadSessionMessagesImpl(
  sessionId: string,
  messages: DisplayMessage[],
  options: SessionLoadOptions,
): Promise<boolean> {
  if (!ownsFeed(sessionId, options.generation)) return false;
  // Turns folded from the replay so far join the live tail this load merges;
  // expand them now rather than leaving them for the burst-end flush. Events
  // still replaying re-defer and flush when their quiet beat ends.
  flushReplayTurns(sessionId);
  const removalGeneration = sessionRemovalGeneration;
  const pageInfo = sessionStore.getMessagePageInfo?.(messages);
  if (pageInfo) {
    sessionMessageHistory.set(sessionId, [...messages]);
    olderMessagesBySession.set(sessionId, pageInfo.hasMore);
    oldestMessageCursorBySession.set(sessionId, pageInfo.oldestMessageId);
  }
  // Load user-owned feed state before rebuilding the transcript. Ordered
  // replay can begin before history arrives; this keeps deleted rows from
  // flashing back into view and restores explicit client errors alongside
  // server-originated evidence.
  await loadFeedPersistence(sessionId, options.signal);
  if (sessionRemovalGeneration !== removalGeneration || !ownsFeed(sessionId, options.generation))
    return false;
  const boundary = displayBoundary(messages);
  // Don't wipe the feed up front — that leaves a visible blank flash for the
  // whole round trip below. Instead remember where "new" entries begin and
  // swap everything in atomically once the fetched history is ready.
  const transitionTail = withoutAnalyzingThoughts(
    feed.filter((entry) => !feedTransitionBaseIds.has(entry.id)),
    analyzingThoughtId,
  );
  // A same-session refresh may run after an earlier refresh has already made
  // replayed reasoning, tools, and errors part of the committed base. Those
  // rows are still durable operational transcript and must not be replaced by
  // the message table, which contains only chat text. Retain them regardless
  // of when this particular refresh began, then add genuinely new tail rows.
  const liveTailAtLoad = mergeFeedTimeline(
    withoutAnalyzingThoughts(operationalEntriesForReload(feed), analyzingThoughtId),
    transitionTail,
  );

  // Filter out messages deleted client-side whose deletion may not yet be
  // reflected in this fetch response (race with an in-flight reload).
  if (deletedMessageIds.size > 0) {
    messages = messages.filter((m) => !deletedMessageIds.has(m.id));
  }

  let timeline: Array<{ messageId?: string; hash?: string }> = [];
  let contextData: {
    mcpServers?: McpToolServerIdentity[];
    lastUsage?: {
      used: number;
      max: number;
      contextKnown: boolean;
      provider?: string;
      model?: string;
      cachedInputTokens?: number;
      breakdown?: ContextBreakdown;
    } | null;
    data?: Array<{
      id: string;
      ts: number;
      kind: string;
      label: string;
      toolInput?: string;
      content: string;
      isError?: boolean;
      prunedForAgent: boolean;
      runRef?: RunRevisionRef;
    }>;
  } = {};
  let contextUsageDelivered = false;
  const timelineRequest = apiFetch(
    apiUrl(`/api/sessions/${sessionId}/timetravel`),
    { signal: options.signal },
    ENRICHMENT_TIMEOUT_MS,
  ).then((res) => parseJsonResponse<{ ok?: boolean; data?: { timeline?: typeof timeline } }>(res));
  // Only the archived tool activity that belongs to this page of messages is
  // requested. The backend otherwise returns the session's whole tool history
  // (hundreds of rows, each up to 4 KB), which a reopened long chat had to
  // merge and lay out before it could paint. The window starts one page-duration
  // before the oldest loaded message so the oldest visible turn keeps the tool
  // rows that produced it; those rows are archived before the answer is saved.
  const oldestCreatedAt = messages.reduce(
    (oldest, message) => Math.min(oldest, message.createdAt),
    Number.POSITIVE_INFINITY,
  );
  const newestCreatedAt = messages.reduce(
    (newest, message) => Math.max(newest, message.createdAt),
    0,
  );
  const contextSince = Number.isFinite(oldestCreatedAt)
    ? Math.max(0, oldestCreatedAt - Math.max(newestCreatedAt - oldestCreatedAt, 5 * 60_000))
    : undefined;
  const contextRequest = apiFetch(
    apiUrl(
      `/api/sessions/${sessionId}/context${contextSince === undefined ? '' : `?since=${contextSince}`}`,
    ),
    {
      signal: options.signal,
    },
    ENRICHMENT_TIMEOUT_MS,
  ).then((res) =>
    parseJsonResponse<{
      ok?: boolean;
      lastUsage?: typeof contextData.lastUsage;
      mcpServers?: McpToolServerIdentity[];
      data?: typeof contextData.data;
    }>(res),
  );

  // Context usage is a live signal, not ancillary transcript enrichment. Apply
  // it as soon as its request completes instead of waiting for timetravel and
  // archived tool history to finish too.
  void contextRequest
    .then((result) => {
      if (
        !result.ok ||
        sessionRemovalGeneration !== removalGeneration ||
        !ownsFeed(sessionId, options.generation)
      )
        return;
      contextData = result;
      if (Array.isArray(result.mcpServers)) setSessionMcpToolRegistry(sessionId, result.mcpServers);
      if (Object.prototype.hasOwnProperty.call(result, 'lastUsage')) {
        contextUsageDelivered = true;
        options.onUsage?.(result.lastUsage ?? null);
      }
    })
    .catch(() => {
      // The allSettled path below handles failed enrichment.
    });
  // Bound the wait. Both requests carry the session switch signal, which
  // apiFetch prefers over its own timeout, so a wedged backend endpoint could
  // otherwise hold the loading surface open indefinitely.
  let enrichmentTimer: ReturnType<typeof setTimeout> | undefined;
  const ancillary = Promise.race([
    Promise.allSettled([timelineRequest, contextRequest]),
    new Promise<typeof ENRICHMENT_TIMED_OUT>((resolve) => {
      enrichmentTimer = setTimeout(() => resolve(ENRICHMENT_TIMED_OUT), ENRICHMENT_TIMEOUT_MS);
    }),
  ]).finally(() => {
    if (enrichmentTimer !== undefined) clearTimeout(enrichmentTimer);
  });

  // The user may have switched to another session while the timeline
  // fetch was in flight; writing this (now stale) history would show the
  // wrong chat's messages in the current chat.
  if (sessionRemovalGeneration !== removalGeneration || !ownsFeed(sessionId, options.generation))
    return false;

  const history = projectMessageRows(sessionId, messages, boundary);

  // Every loaded message is persisted now: its live turn (if any) is superseded
  // and identity, not text, decides which live rows the history replaces.
  const loadedMessageIds = new Set(messages.map((message) => message.id));
  settleLoadedTurns(
    sessionId,
    messages.filter((message) => message.role === 'assistant').map((message) => message.id),
  );
  // Archived tool rows for a turn that has persisted parts are already in the
  // turn's rows. Archive ids are not provider call ids, so the match is by time:
  // a row inside (previous message, assistant] belongs to that assistant turn.
  const coveredByParts = turnPartsWindows(messages);

  // The live tail holds the turn we just watched stream in. By the time we
  // reload, that turn is persisted and present in `history`, so its rows are
  // dropped by identity: a live manager row by its turn message id, a live user
  // row by the persisted id bound at send time. Rows of turns that are not yet
  // persisted, ephemeral rows and worker rows are kept.
  const dedupedLiveTail = omitPersistedStopMarkers(
    history,
    withoutAnalyzingThoughts(
      liveTailAtLoad.filter((entry) => {
        const clientEntryId = entry.metadata?.clientEntryId;
        if (
          typeof clientEntryId === 'string' &&
          persistenceForSession(sessionId).entries.some(
            (persisted) => persisted.id === clientEntryId,
          )
        ) {
          return false;
        }
        return !isRowPersistedIn(entry, loadedMessageIds);
      }),
      analyzingThoughtId,
    ),
  );
  // Text history is the critical path. Commit it immediately; timeline hashes
  // and archived tool proof enrich the same isolated session afterward.
  // The message history is authoritative for text, while the retained live
  // rows carry durable causal anchors. Merge them now rather than appending
  // one lane after the other so a replayed reasoning row remains before the
  // persisted answer it produced even when their wall clocks disagree.
  feed = visibleEntriesForSession(
    sessionId,
    withoutAnalyzingThoughts(
      mergeFeedTimeline(history, persistedClientErrorEntries(sessionId), dedupedLiveTail),
      analyzingThoughtId,
    ),
  );
  const committedIds = new Set(feed.map((entry) => entry.id));
  feedTransitionBaseIds = committedIds;
  sessionFeedCache.set(sessionId, cloneEntries(feed));
  feedVersion++;
  resetStreamingRevision();
  analyzingThoughtId = null;
  rebuildGroupedFeedNow();
  // Reveal the chat as soon as its text is committed. The previous version held
  // the loading surface up until the timeline and archived-tool lanes resolved
  // (bounded at ENRICHMENT_TIMEOUT_MS), so opening a chat sat behind a spinner
  // for up to three seconds and then appeared already scrolled. Enrichment is
  // not part of "can I read this chat": it is merged below, after the reader
  // already has the transcript, and the merged rows must not move their view.
  if (options.loadAncillary !== false) endSessionLoad(options.loadToken ?? -1, sessionId);
  if (options.loadAncillary === false) return true;

  const ancillaryResult = await ancillary;
  // A timed-out lane may still land later. Merging it after the reveal grows the
  // transcript below the reader, which the suspended autoscroll controller does
  // not chase; the reveal already happened above.
  if (ancillaryResult === ENRICHMENT_TIMED_OUT) return true;
  const [timelineResult, contextResult] = ancillaryResult;
  if (
    options.signal?.aborted ||
    sessionRemovalGeneration !== removalGeneration ||
    !ownsFeed(sessionId, options.generation)
  )
    return true;
  if (timelineResult.status === 'fulfilled' && timelineResult.value.ok) {
    timeline = timelineResult.value.data?.timeline ?? [];
  }
  if (contextResult.status === 'fulfilled' && contextResult.value.ok) {
    contextData = contextResult.value;
    if (Array.isArray(contextData.mcpServers)) {
      setSessionMcpToolRegistry(sessionId, contextData.mcpServers);
    }
  }
  // Restore archived tool activity (tool runs aren't part of message history —
  // without this, reopening a chat silently dropped all proof-of-work).
  let toolHistory: FeedEntry[] = [];
  try {
    if (
      Object.prototype.hasOwnProperty.call(contextData, 'lastUsage') &&
      ownsFeed(sessionId, options.generation) &&
      !contextUsageDelivered
    ) {
      // `null` means no matching saved measurement was available. The caller
      // decides whether the branch actually changed; an ordinary refresh must
      // not erase a newer live reading merely because persistence is behind.
      options.onUsage?.(contextData.lastUsage ?? null);
    }
    if (Array.isArray(contextData.data)) {
      toolHistory = contextData.data
        .filter((e) => !coveredByParts.some((window) => e.ts > window.from && e.ts <= window.to))
        .map((e) => {
          const name = e.label.split(' ')[0] || 'tool';
          const input = parseArchivedToolInput(e.toolInput ?? e.label.slice(name.length + 1));
          return {
            id: `arch-${e.id}`,
            timestamp: e.ts,
            type: 'tool_result' as const,
            agentId: 'kory-manager',
            agentName: 'Kory',
            glowClass: '',
            text: e.content || e.label,
            agentHidden: e.prunedForAgent,
            metadata: {
              sessionId,
              ...(e.runRef ? { runRef: e.runRef } : {}),
              ...(input && { toolCall: { id: e.id, name, input } }),
              ...(!input && e.toolInput && { toolInputPreview: e.toolInput }),
              toolResult: {
                callId: e.id,
                name,
                output: e.content,
                isError: e.isError === true,
                durationMs: 0,
                archiveId: e.id,
              },
            },
          };
        });
    }
  } catch (err: unknown) {
    /* archive unavailable — text history still loads */
    console.debug(
      'Failed to load archived tool history:',
      err instanceof Error ? err.message : String(err),
    );
  }
  if (sessionRemovalGeneration !== removalGeneration || !ownsFeed(sessionId, options.generation))
    return false;

  const enrichedHistory = history.map((entry) => ({
    ...entry,
    ghostHash:
      typeof entry.metadata?.messageId === 'string'
        ? timeline.find((item) => item.messageId === entry.metadata?.messageId)?.hash
        : undefined,
  }));
  // Preserve both the retained live rows committed with text history and any
  // rows that arrived while ancillary history was loading. The snapshot is
  // identified by feed IDs, not its old array position, because canonical
  // ordering may interleave those lanes.
  // Rows of the committed tail may have been re-expanded in place since the
  // text commit (a turn grows under the same ids), so take the current version.
  const currentById = new Map(feed.map((entry) => [entry.id, entry]));
  const liveSinceTextCommit = feed.filter((entry) => !committedIds.has(entry.id));
  const liveAcrossReload = omitPersistedStopMarkers(
    history,
    mergeFeedTimeline(
      dedupedLiveTail.map((entry) => currentById.get(entry.id) ?? entry),
      liveSinceTextCommit,
    ).filter((entry) => !isRowPersistedIn(entry, loadedMessageIds)),
  );
  const liveOperational = operationalEntriesForReload(liveAcrossReload);
  const archivedWithoutLiveDuplicates = omitArchivedToolDuplicates(toolHistory, liveOperational);
  const merged = mergeFeedTimeline(
    enrichedHistory,
    persistedClientErrorEntries(sessionId),
    archivedWithoutLiveDuplicates,
    liveOperational,
  );
  // Anything pushed onto the feed while we awaited (live stream events for
  // this session) belongs after history — everything before
  // feedLengthAtStart is stale (either the old session's content, on a
  // switch, or this same session's now-persisted turn) and gets replaced.
  // Preserve only events that arrived after the immediate text-history commit.
  // Cached pre-switch rows were replaced above and can never leak back in.
  //
  // `merged` already includes `liveOperational` (a subset of the tail), so
  // drop those IDs from the tail before concatenating — otherwise the same
  // entry appears twice and Svelte's keyed each block crashes with
  // `each_key_duplicate`.
  const mergedIds = new Set(merged.map((e) => e.id));
  const tailAfterMerged = liveAcrossReload.filter((e) => !mergedIds.has(e.id));
  feed = visibleEntriesForSession(
    sessionId,
    withoutAnalyzingThoughts(mergeFeedTimeline(merged, tailAfterMerged), analyzingThoughtId),
  );
  feedTransitionBaseIds = new Set(feed.map((entry) => entry.id));
  sessionFeedCache.set(sessionId, cloneEntries(feed));
  feedVersion++;
  resetStreamingRevision();
  analyzingThoughtId = null;
  rebuildGroupedFeedNow();
  // The transcript is complete now. `loadSessionMessages` drops the loading
  // surface in its finally block, so the reader's first paint is this full
  // layout rather than the estimate-sized text page from above.
  return true;
}

async function loadOlderSessionMessages(sessionId: string): Promise<boolean> {
  if (
    !sessionId ||
    sessionId !== sessionStore.activeSessionId ||
    loadingOlderSessionId === sessionId
  ) {
    return false;
  }
  if (olderMessagesBySession.get(sessionId) !== true) return false;
  const current = sessionMessageHistory.get(sessionId) ?? [];
  const oldestMessageId = oldestMessageCursorBySession.get(sessionId);
  if (!oldestMessageId) return false;
  const removalGeneration = sessionRemovalGeneration;
  loadingOlderSessionId = sessionId;
  try {
    const older = await sessionStore.fetchMessages(sessionId, undefined, {
      beforeMessageId: oldestMessageId,
    });
    if (
      sessionRemovalGeneration !== removalGeneration ||
      sessionId !== sessionStore.activeSessionId ||
      feedSessionId !== sessionId
    )
      return false;
    const pageInfo = sessionStore.getMessagePageInfo?.(older);
    const existing = new Set(current.map((message) => message.id));
    const combined = [...older.filter((message) => !existing.has(message.id)), ...current];
    sessionStore.copyMessageDisplayMetadata(
      combined,
      messagesForMetadata(current, older),
      pageInfo,
    );
    sessionMessageHistory.set(sessionId, combined);
    olderMessagesBySession.set(sessionId, pageInfo?.hasMore === true);
    oldestMessageCursorBySession.set(sessionId, pageInfo?.oldestMessageId ?? null);
    if (combined.length !== current.length) {
      // Reuse the normal atomic history reducer so variants, operational rows,
      // and scroll anchoring remain consistent with an initial load.
      await loadSessionMessages(sessionId, combined, { loadAncillary: false });
    }
    return combined.length !== current.length;
  } finally {
    if (loadingOlderSessionId === sessionId) loadingOlderSessionId = '';
  }
}

function messagesForMetadata(current: DisplayMessage[], older: DisplayMessage[]): DisplayMessage[] {
  // The current page carries the authoritative branch boundary. The older
  // page only contributes its cursor metadata, so preserve the current page's
  // identity when rebuilding the combined feed.
  return current.length > 0 ? current : older;
}

// ─── Exported Store ─────────────────────────────────────────────────────────

export const feedStore = {
  get feed() {
    return feed;
  },
  get groupedFeed() {
    return groupedFeed;
  },
  get length() {
    return feed.length;
  },
  get sessionId() {
    return feedSessionId;
  },
  get transitionGeneration() {
    return feedTransitionGeneration;
  },
  get isLoadingSession() {
    return !!feedSessionId && loadingSessionId === feedSessionId;
  },
  /** Monotonic count of messages the reader has sent in this transcript. */
  get userSendRevision() {
    return userSendRevision;
  },
  get hasOlderMessages() {
    return olderMessagesBySession.get(feedSessionId) === true;
  },
  get isLoadingOlderMessages() {
    return loadingOlderSessionId === feedSessionId;
  },
  addFeedEntryForSession,
  accumulateFeedEntry,
  addUserMessage,
  removeAnalyzingThoughtEntries,
  addClientError,
  upsertCompaction,
  applyManagerTurnEvent,
  removeEntries,
  deleteEntry,
  setEntryVisibility,
  bindMessageIdentity,
  setUserEntryVisibility,
  loadFeedPersistence,
  visibleEntriesForSession,
  finalizeThinking,
  recordReasoningUsage,
  finalizeSessionThinking: (sessionId: string, agentId?: string, endedAt: number | null = null) =>
    finalizeThinking(sessionId, agentId, endedAt),
  closeStreamTurn,
  completeToolCall,
  beginThinking,
  getThinkingStart,
  updateToolCall,
  findToolCallInput,
  removeContentEntriesForAgent,
  discardThreadDraft,
  clearFeed,
  resetSessionFeed,
  forgetSessionFeed,
  activateSessionFeed,
  finishSessionLoad,
  noteReplayBurst,
  finishReplayBurst,
  endReplayBurst,
  isReplayingSession: (sessionId: string) => {
    void replaySessionsVersion;
    return !!sessionId && replayQuietTimers.has(sessionId);
  },
  ownsFeed,
  lastEntryForSession,
  sessionReader,
  latestToolEntryForSession,
  loadSessionMessages,
  loadOlderSessionMessages,
  resolveGlowClass,
  getGroupedEntries,
  isDuplicateError,
  nextFeedId,
};
