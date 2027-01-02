/**
 * Fallback chains: what runs after the active model runs out of usage, is rate
 * limited, errors or times out.
 *
 * Two scopes, resolved chat → role → default by the backend:
 * - project chains per role (`default`, `manager`, `worker`, `critic`) at
 *   `/api/agent/fallback-chain`;
 * - a per-chat override at `/api/sessions/:id/fallback-chain`.
 *
 * Every session-bound mutation takes `sessionId` first and never defaults to
 * the open chat (AGENTS.md, Session identity is required). Live hops arrive as
 * `session.fallback.hop`; the WebSocket handler records them here per session.
 */

import { SvelteMap } from 'svelte/reactivity';
import {
  FALLBACK_CHAIN_ROLES,
  normalizeFallbackChain,
  type FallbackChain,
  type FallbackChainRole,
  type FallbackHopReason,
  type FallbackStep,
} from '@koryphaios/shared';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { onSessionRemoved, onSessionsRemoved } from './session-removal';

/** Live status of one saved step, as the backend describes it. */
export type FallbackStepStatus =
  | 'ready'
  | 'provider_disconnected'
  | 'model_unverified'
  | 'model_unavailable'
  | 'not_chat_provider'
  | 'missing_provider';

/**
 * What a step row shows: a server status, `pending` while an optimistic save
 * is in flight, or `unsaved` for a step added in an editor and not yet saved.
 */
export type FallbackStepDisplayStatus = FallbackStepStatus | 'pending' | 'unsaved';

export interface DescribedFallbackChain extends FallbackChain {
  stepStatuses: FallbackStepDisplayStatus[];
}

export type FallbackChainScope =
  { kind: 'session'; sessionId: string } | { kind: 'role'; role: FallbackChainRole };

export type FallbackSaveResult =
  { ok: true } | { ok: false; error: string; stepIndex?: number; status: number };

/** Statuses the backend refuses to save. */
export const BLOCKING_FALLBACK_STATUSES: ReadonlySet<FallbackStepDisplayStatus> = new Set([
  'model_unavailable',
  'not_chat_provider',
  'missing_provider',
]);

export interface FallbackStatusMeta {
  label: string;
  tone: 'ok' | 'warning' | 'error' | 'muted';
  explanation: string;
}

export const FALLBACK_STATUS_META: Record<FallbackStepDisplayStatus, FallbackStatusMeta> = {
  ready: { label: 'Ready', tone: 'ok', explanation: 'Connected and offering this model.' },
  pending: {
    label: 'Checking',
    tone: 'muted',
    explanation: 'Saving; the server has not checked this step yet.',
  },
  unsaved: {
    label: 'Unsaved',
    tone: 'muted',
    explanation: 'Not saved yet; saving checks this step against its provider.',
  },
  provider_disconnected: {
    label: 'Disconnected',
    tone: 'warning',
    explanation:
      'The provider is not connected. The step is saved and skipped until you connect it.',
  },
  model_unverified: {
    label: 'Unverified',
    tone: 'warning',
    explanation: 'The provider did not publish a model list, so this model could not be checked.',
  },
  model_unavailable: {
    label: 'Unavailable',
    tone: 'error',
    explanation: 'The connected provider does not offer this model. Pick another model.',
  },
  not_chat_provider: {
    label: 'Not a chat provider',
    tone: 'error',
    explanation: 'This provider cannot run chat turns, so it cannot be a fallback.',
  },
  missing_provider: {
    label: 'No provider',
    tone: 'error',
    explanation: 'This step names no provider. Pick the model again.',
  },
};

const STEP_STATUSES = new Set<string>([
  'ready',
  'provider_disconnected',
  'model_unverified',
  'model_unavailable',
  'not_chat_provider',
  'missing_provider',
]);

/** How long the composer button shows "Now on: …" after a hop. */
export const FALLBACK_HOP_HIGHLIGHT_MS = 8_000;

export interface FallbackHopRecord {
  sessionId: string;
  messageId: string;
  agentId?: string;
  fromModel: string;
  toModel: string;
  fromProvider?: string;
  toProvider?: string;
  reason: FallbackHopReason;
  stepIndex: number;
  receivedAt: number;
}

/** Where the chain a chat's manager runs on comes from. */
export type FallbackChainSource = 'chat' | 'manager' | 'default' | 'none';

const HOP_REASONS = new Set<string>(['usage_limit', 'rate_limit', 'provider_error', 'timeout']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stepKey(step: Pick<FallbackStep, 'provider' | 'model'>): string {
  return `${step.provider}:${step.model}`;
}

/** Parse the backend's `chain + stepStatuses` view. Unknown statuses read as unverified. */
export function parseDescribedChain(input: unknown): DescribedFallbackChain | null {
  if (!isRecord(input)) return null;
  const chain = normalizeFallbackChain(input);
  const raw = Array.isArray(input.stepStatuses) ? input.stepStatuses : [];
  const stepStatuses = chain.steps.map((_, index) => {
    const status = raw[index];
    return typeof status === 'string' && STEP_STATUSES.has(status)
      ? (status as FallbackStepStatus)
      : 'model_unverified';
  });
  return { ...chain, stepStatuses };
}

/** A chain to show while a save is in flight: known steps keep their status. */
function optimisticChain(
  chain: FallbackChain,
  previous: DescribedFallbackChain | null | undefined,
): DescribedFallbackChain {
  const known = new Map<string, FallbackStepDisplayStatus>();
  previous?.steps.forEach((step, index) => {
    const status = previous.stepStatuses[index];
    if (status) known.set(stepKey(step), status);
  });
  return {
    ...cloneChain(chain),
    stepStatuses: chain.steps.map((step) => known.get(stepKey(step)) ?? 'pending'),
  };
}

export function cloneChain(chain: FallbackChain): FallbackChain {
  return {
    steps: chain.steps.map((step) => ({ ...step })),
    triggers: { ...chain.triggers },
    returnToPrimary: chain.returnToPrimary,
  };
}

/** Strip display-only fields so the PUT body matches the request schema. */
function requestChain(chain: FallbackChain): FallbackChain {
  return {
    steps: chain.steps.map((step) => {
      const out: FallbackStep = { provider: step.provider, model: step.model };
      if (step.reasoningLevel) out.reasoningLevel = step.reasoningLevel;
      if (step.label) out.label = step.label;
      return out;
    }),
    triggers: { ...chain.triggers },
    returnToPrimary: chain.returnToPrimary,
  };
}

/**
 * The step a rejection names. The role route returns `stepIndex`; the chat
 * route returns only the backend's own `Step N…` message, which is the
 * contract `fallbackStepError()` writes.
 */
function rejectedStepIndex(body: Record<string, unknown>, error: string): number | undefined {
  if (Number.isSafeInteger(body.stepIndex)) return body.stepIndex as number;
  const match = /^Step (\d+)\b/.exec(error);
  return match ? Number(match[1]) - 1 : undefined;
}

async function readFailure(res: Response, fallback: string): Promise<FallbackSaveResult> {
  const body = (await parseJsonResponse(res)) as Record<string, unknown>;
  const error = typeof body.error === 'string' && body.error ? body.error : fallback;
  const stepIndex = rejectedStepIndex(body, error);
  return {
    ok: false,
    error,
    status: res.status,
    ...(stepIndex !== undefined ? { stepIndex } : {}),
  };
}

function networkFailure(err: unknown, fallback: string): FallbackSaveResult {
  return {
    ok: false,
    error: err instanceof Error && err.message ? err.message : fallback,
    status: 0,
  };
}

function createFallbackChainStore() {
  let roleChains = $state<Partial<Record<FallbackChainRole, DescribedFallbackChain>>>({});
  let roleLoaded = $state(false);
  let roleError = $state<string | null>(null);
  /** undefined = not loaded; null = the chat has no override. */
  const sessionChains = new SvelteMap<string, DescribedFallbackChain | null>();
  const sessionErrors = new SvelteMap<string, string>();
  const hops = new SvelteMap<string, FallbackHopRecord>();
  const hopTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let roleRequest = 0;
  const sessionRequest = new Map<string, number>();

  function applyRoleView(input: unknown) {
    const next: Partial<Record<FallbackChainRole, DescribedFallbackChain>> = {};
    if (isRecord(input)) {
      for (const role of FALLBACK_CHAIN_ROLES) {
        const chain = parseDescribedChain(input[role]);
        if (chain) next[role] = chain;
      }
    }
    roleChains = next;
  }

  async function loadRoleChains(): Promise<void> {
    const request = ++roleRequest;
    try {
      const res = await apiFetch(apiUrl('/api/agent/fallback-chain'));
      const body = (await parseJsonResponse(res)) as Record<string, unknown>;
      if (request !== roleRequest) return;
      if (!res.ok || body.ok === false) {
        roleError = typeof body.error === 'string' ? body.error : 'Could not load fallback chains.';
        return;
      }
      applyRoleView(isRecord(body.data) ? body.data.chains : undefined);
      roleLoaded = true;
      roleError = null;
    } catch (err) {
      if (request === roleRequest) {
        roleError = err instanceof Error ? err.message : 'Could not load fallback chains.';
      }
    }
  }

  async function saveRoleChain(
    role: FallbackChainRole,
    chain: FallbackChain | null,
  ): Promise<FallbackSaveResult> {
    const previous = roleChains;
    const optimistic = { ...previous };
    if (chain) optimistic[role] = optimisticChain(chain, previous[role]);
    else delete optimistic[role];
    roleChains = optimistic;
    const request = ++roleRequest;
    try {
      const res = await apiFetch(apiUrl('/api/agent/fallback-chain'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role, chain: chain ? requestChain(chain) : null }),
      });
      if (!res.ok) {
        const failure = await readFailure(res, 'Could not save the fallback chain.');
        if (request === roleRequest) roleChains = previous;
        return failure;
      }
      const body = (await parseJsonResponse(res)) as Record<string, unknown>;
      if (body.ok === false) {
        if (request === roleRequest) roleChains = previous;
        return {
          ok: false,
          error: String(body.error ?? 'Could not save the fallback chain.'),
          status: res.status,
        };
      }
      if (request === roleRequest) {
        applyRoleView(isRecord(body.data) ? body.data.chains : undefined);
        roleLoaded = true;
        roleError = null;
      }
      return { ok: true };
    } catch (err) {
      if (request === roleRequest) roleChains = previous;
      return networkFailure(err, 'Could not save the fallback chain.');
    }
  }

  function nextSessionRequest(sessionId: string): number {
    const request = (sessionRequest.get(sessionId) ?? 0) + 1;
    sessionRequest.set(sessionId, request);
    return request;
  }

  async function loadSessionChain(sessionId: string): Promise<void> {
    if (!sessionId) return;
    const request = nextSessionRequest(sessionId);
    try {
      const res = await apiFetch(
        apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/fallback-chain`),
      );
      const body = (await parseJsonResponse(res)) as Record<string, unknown>;
      if (sessionRequest.get(sessionId) !== request) return;
      if (!res.ok || body.ok === false) {
        sessionErrors.set(
          sessionId,
          typeof body.error === 'string'
            ? body.error
            : 'Could not load this chat’s fallback chain.',
        );
        return;
      }
      sessionChains.set(
        sessionId,
        parseDescribedChain(isRecord(body.data) ? body.data.chain : null),
      );
      sessionErrors.delete(sessionId);
    } catch (err) {
      if (sessionRequest.get(sessionId) === request) {
        sessionErrors.set(
          sessionId,
          err instanceof Error ? err.message : 'Could not load this chat’s fallback chain.',
        );
      }
    }
  }

  async function writeSessionChain(
    sessionId: string,
    chain: FallbackChain | null,
  ): Promise<FallbackSaveResult> {
    if (!sessionId) return { ok: false, error: 'No chat is selected.', status: 0 };
    const previous = sessionChains.get(sessionId);
    const hadPrevious = sessionChains.has(sessionId);
    sessionChains.set(sessionId, chain ? optimisticChain(chain, previous) : null);
    const request = nextSessionRequest(sessionId);
    const restore = () => {
      if (sessionRequest.get(sessionId) !== request) return;
      if (hadPrevious) sessionChains.set(sessionId, previous ?? null);
      else sessionChains.delete(sessionId);
    };
    try {
      const url = apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/fallback-chain`);
      const res = await apiFetch(
        url,
        chain
          ? {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chain: requestChain(chain) }),
            }
          : { method: 'DELETE' },
      );
      if (!res.ok) {
        const failure = await readFailure(res, 'Could not save this chat’s fallback chain.');
        restore();
        return failure;
      }
      const body = (await parseJsonResponse(res)) as Record<string, unknown>;
      if (body.ok === false) {
        restore();
        return {
          ok: false,
          error: String(body.error ?? 'Could not save this chat’s fallback chain.'),
          status: res.status,
        };
      }
      if (sessionRequest.get(sessionId) === request) {
        sessionChains.set(
          sessionId,
          parseDescribedChain(isRecord(body.data) ? body.data.chain : null),
        );
        sessionErrors.delete(sessionId);
      }
      return { ok: true };
    } catch (err) {
      restore();
      return networkFailure(err, 'Could not save this chat’s fallback chain.');
    }
  }

  function clearHopTimer(sessionId: string) {
    const timer = hopTimers.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    hopTimers.delete(sessionId);
  }

  /**
   * Record a `session.fallback.hop` for `sessionId`. The envelope's session is
   * the authority; a payload naming a different chat is ignored. Only manager
   * hops (no `agentId`) drive the composer highlight.
   */
  function noteHop(
    sessionId: string,
    payload: unknown,
    now = Date.now(),
  ): FallbackHopRecord | null {
    if (!sessionId || !isRecord(payload)) return null;
    if (
      typeof payload.sessionId === 'string' &&
      payload.sessionId &&
      payload.sessionId !== sessionId
    ) {
      return null;
    }
    if (typeof payload.fromModel !== 'string' || typeof payload.toModel !== 'string') return null;
    if (typeof payload.reason !== 'string' || !HOP_REASONS.has(payload.reason)) return null;
    const stepIndex = Number.isSafeInteger(payload.stepIndex) ? (payload.stepIndex as number) : 0;
    const record: FallbackHopRecord = {
      sessionId,
      messageId: typeof payload.messageId === 'string' ? payload.messageId : '',
      fromModel: payload.fromModel,
      toModel: payload.toModel,
      reason: payload.reason as FallbackHopReason,
      stepIndex,
      receivedAt: now,
      ...(typeof payload.agentId === 'string' && payload.agentId
        ? { agentId: payload.agentId }
        : {}),
      ...(typeof payload.fromProvider === 'string' ? { fromProvider: payload.fromProvider } : {}),
      ...(typeof payload.toProvider === 'string' ? { toProvider: payload.toProvider } : {}),
    };
    if (record.agentId) return record;
    hops.set(sessionId, record);
    clearHopTimer(sessionId);
    hopTimers.set(
      sessionId,
      setTimeout(() => {
        hopTimers.delete(sessionId);
        if (hops.get(sessionId) === record) hops.delete(sessionId);
      }, FALLBACK_HOP_HIGHLIGHT_MS),
    );
    return record;
  }

  function clearHop(sessionId: string) {
    clearHopTimer(sessionId);
    hops.delete(sessionId);
  }

  /** Drop everything held for a deleted chat. */
  function forgetSession(sessionId: string) {
    clearHop(sessionId);
    sessionChains.delete(sessionId);
    sessionErrors.delete(sessionId);
    sessionRequest.delete(sessionId);
  }

  function effectiveChain(sessionId: string): {
    chain: DescribedFallbackChain | null;
    source: FallbackChainSource;
  } {
    const chat = sessionId ? sessionChains.get(sessionId) : undefined;
    if (chat) return { chain: chat, source: 'chat' };
    if (roleChains.manager) return { chain: roleChains.manager, source: 'manager' };
    if (roleChains.default) return { chain: roleChains.default, source: 'default' };
    return { chain: null, source: 'none' };
  }

  function reset() {
    for (const timer of hopTimers.values()) clearTimeout(timer);
    hopTimers.clear();
    hops.clear();
    sessionChains.clear();
    sessionErrors.clear();
    sessionRequest.clear();
    roleChains = {};
    roleLoaded = false;
    roleError = null;
    roleRequest = 0;
  }

  return {
    get roleChains() {
      return roleChains;
    },
    get roleLoaded() {
      return roleLoaded;
    },
    get roleError() {
      return roleError;
    },
    roleChain(role: FallbackChainRole): DescribedFallbackChain | null {
      return roleChains[role] ?? null;
    },
    sessionChain(sessionId: string): DescribedFallbackChain | null | undefined {
      return sessionChains.get(sessionId);
    },
    sessionLoaded(sessionId: string): boolean {
      return sessionChains.has(sessionId);
    },
    sessionError(sessionId: string): string | undefined {
      return sessionErrors.get(sessionId);
    },
    activeHop(sessionId: string): FallbackHopRecord | undefined {
      return hops.get(sessionId);
    },
    effectiveChain,
    loadRoleChains,
    saveRoleChain,
    loadSessionChain,
    saveSessionChain: (sessionId: string, chain: FallbackChain) =>
      writeSessionChain(sessionId, chain),
    clearSessionChain: (sessionId: string) => writeSessionChain(sessionId, null),
    noteHop,
    clearHop,
    forgetSession,
    /** Test seam. */
    reset,
  };
}

export const fallbackChainStore = createFallbackChainStore();

onSessionRemoved((sessionId) => fallbackChainStore.forgetSession(sessionId));
onSessionsRemoved((sessionIds) => {
  for (const sessionId of sessionIds) fallbackChainStore.forgetSession(sessionId);
});
