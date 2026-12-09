// Linked pull request status for a chat, keyed by sessionId.
//
// GET /pull-request/status returns the cached snapshot (or forces a GitHub
// read with ?refresh=true); `session.pull_request_status` pushes a new snapshot
// whenever its signature changes.

import type {
  PullRequestFailureSendResult,
  PullRequestStatusSnapshot,
  PullRequestStatusUpdatedPayload,
  PullRequestStatusView,
  WSMessage,
} from '@koryphaios/shared';

export interface PullRequestStoreDeps {
  request<T>(sessionId: string, path: string, init?: RequestInit): Promise<T>;
}

function base(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/pull-request`;
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export type PullRequestCheckBucket = 'pass' | 'fail' | 'pending' | 'skipped';

export function checkBucket(state: string): PullRequestCheckBucket {
  switch (state) {
    case 'success':
      return 'pass';
    case 'pending':
      return 'pending';
    case 'neutral':
    case 'skipped':
      return 'skipped';
    default:
      return 'fail';
  }
}

export function createPullRequestStore(deps: PullRequestStoreDeps) {
  let views = $state<Record<string, PullRequestStatusView>>({});
  let loading = $state<Record<string, boolean>>({});
  let sending = $state<Record<string, boolean>>({});
  let errors = $state<Record<string, string>>({});
  const generations = new Map<string, number>();

  function setError(sessionId: string, text: string | null): void {
    if (text) errors = { ...errors, [sessionId]: text };
    else if (errors[sessionId] !== undefined) {
      const { [sessionId]: _dropped, ...rest } = errors;
      errors = rest;
    }
  }

  async function load(
    sessionId: string,
    options: { refresh?: boolean } = {},
  ): Promise<PullRequestStatusView | null> {
    if (!sessionId) return null;
    const generation = (generations.get(sessionId) ?? 0) + 1;
    generations.set(sessionId, generation);
    loading = { ...loading, [sessionId]: true };
    try {
      const body = await deps.request<{ data: PullRequestStatusView }>(
        sessionId,
        `${base(sessionId)}/status${options.refresh ? '?refresh=true' : ''}`,
      );
      if (generations.get(sessionId) !== generation) return views[sessionId] ?? null;
      views = { ...views, [sessionId]: body.data };
      setError(sessionId, null);
      return body.data;
    } catch (error) {
      if (generations.get(sessionId) === generation) {
        setError(sessionId, message(error, 'Could not read the pull request status'));
      }
      return views[sessionId] ?? null;
    } finally {
      if (generations.get(sessionId) === generation) loading = { ...loading, [sessionId]: false };
    }
  }

  async function sendFailures(sessionId: string): Promise<PullRequestFailureSendResult | null> {
    if (sending[sessionId]) return null;
    sending = { ...sending, [sessionId]: true };
    try {
      const body = await deps.request<{ data: PullRequestFailureSendResult }>(
        sessionId,
        `${base(sessionId)}/send-failures`,
        { method: 'POST' },
      );
      setError(sessionId, null);
      return body.data;
    } catch (error) {
      setError(sessionId, message(error, 'Could not send the failures to the agent'));
      return null;
    } finally {
      sending = { ...sending, [sessionId]: false };
    }
  }

  function handleUpdate(msg: WSMessage): void {
    const payload = msg.payload as Partial<PullRequestStatusUpdatedPayload> | undefined;
    const sessionId = msg.sessionId;
    if (!sessionId || !payload?.status) return;
    if (payload.sessionId && payload.sessionId !== sessionId) return;
    const status: PullRequestStatusSnapshot = payload.status;
    // A pushed snapshot is newer than any read already in flight.
    generations.set(sessionId, (generations.get(sessionId) ?? 0) + 1);
    loading = { ...loading, [sessionId]: false };
    views = { ...views, [sessionId]: { linked: true, status } };
  }

  return {
    view(sessionId: string): PullRequestStatusView | null {
      return views[sessionId] ?? null;
    },
    isLoading(sessionId: string): boolean {
      return loading[sessionId] === true;
    },
    isSending(sessionId: string): boolean {
      return sending[sessionId] === true;
    },
    error(sessionId: string): string | null {
      return errors[sessionId] ?? null;
    },
    /** Failing checks plus change requests: what "Send failures to agent" would carry. */
    actionableCount(sessionId: string): number {
      const status = views[sessionId]?.status;
      if (!status) return 0;
      const changeRequests = status.reviews.filter((r) => r.state === 'changes_requested').length;
      return status.failingCheckCount + changeRequests;
    },
    load,
    sendFailures,
    handleUpdate,
  };
}

export type PullRequestStore = ReturnType<typeof createPullRequestStore>;
