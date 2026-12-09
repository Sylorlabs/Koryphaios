// Inline review comments on a chat's diff, keyed by sessionId.
//
// REST is authoritative for writes; `session.review_comments` carries the full
// list after any change (including one made from another window), so the store
// replaces the chat's list wholesale when it arrives. Every call names its chat.

import type {
  ReviewComment,
  ReviewCommentCreateRequest,
  ReviewCommentSendResult,
  ReviewCommentsUpdatedPayload,
  WSMessage,
} from '@koryphaios/shared';

export interface ReviewCommentStoreDeps {
  request<T>(sessionId: string, path: string, init?: RequestInit): Promise<T>;
}

function base(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/review-comments`;
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function createReviewCommentStore(deps: ReviewCommentStoreDeps) {
  let comments = $state<Record<string, ReviewComment[]>>({});
  let loading = $state<Record<string, boolean>>({});
  let sending = $state<Record<string, boolean>>({});
  let errors = $state<Record<string, string>>({});
  const generations = new Map<string, number>();

  function bump(sessionId: string): number {
    const next = (generations.get(sessionId) ?? 0) + 1;
    generations.set(sessionId, next);
    return next;
  }

  function setComments(sessionId: string, next: ReviewComment[]): void {
    comments = { ...comments, [sessionId]: next };
  }

  function setError(sessionId: string, text: string | null): void {
    if (text) errors = { ...errors, [sessionId]: text };
    else if (errors[sessionId] !== undefined) {
      const { [sessionId]: _dropped, ...rest } = errors;
      errors = rest;
    }
  }

  function upsert(sessionId: string, comment: ReviewComment): void {
    const list = comments[sessionId] ?? [];
    const index = list.findIndex((c) => c.id === comment.id);
    setComments(
      sessionId,
      index < 0 ? [...list, comment] : list.map((c, i) => (i === index ? comment : c)),
    );
  }

  async function load(sessionId: string): Promise<ReviewComment[]> {
    if (!sessionId) return [];
    const generation = bump(sessionId);
    loading = { ...loading, [sessionId]: true };
    try {
      const body = await deps.request<{ data: { comments: ReviewComment[] } }>(
        sessionId,
        `${base(sessionId)}?status=all`,
      );
      if (generations.get(sessionId) !== generation) return comments[sessionId] ?? [];
      const list = Array.isArray(body.data?.comments) ? body.data.comments : [];
      setComments(sessionId, list);
      setError(sessionId, null);
      return list;
    } catch (error) {
      if (generations.get(sessionId) === generation) {
        setError(sessionId, message(error, 'Could not load review comments'));
      }
      return comments[sessionId] ?? [];
    } finally {
      if (generations.get(sessionId) === generation) loading = { ...loading, [sessionId]: false };
    }
  }

  async function add(
    sessionId: string,
    request: ReviewCommentCreateRequest,
  ): Promise<ReviewComment | null> {
    try {
      const body = await deps.request<{ data: { comment: ReviewComment } }>(
        sessionId,
        base(sessionId),
        {
          method: 'POST',
          body: JSON.stringify(request),
        },
      );
      bump(sessionId); // an older in-flight list must not drop the new comment
      upsert(sessionId, body.data.comment);
      setError(sessionId, null);
      return body.data.comment;
    } catch (error) {
      setError(sessionId, message(error, 'Could not save the comment'));
      return null;
    }
  }

  async function resolve(sessionId: string, commentId: string): Promise<boolean> {
    try {
      const body = await deps.request<{ data: { comment: ReviewComment } }>(
        sessionId,
        `${base(sessionId)}/${encodeURIComponent(commentId)}/resolve`,
        { method: 'POST' },
      );
      bump(sessionId);
      upsert(sessionId, body.data.comment);
      return true;
    } catch (error) {
      setError(sessionId, message(error, 'Could not resolve the comment'));
      return false;
    }
  }

  async function remove(sessionId: string, commentId: string): Promise<boolean> {
    try {
      await deps.request(sessionId, `${base(sessionId)}/${encodeURIComponent(commentId)}`, {
        method: 'DELETE',
      });
      bump(sessionId);
      setComments(
        sessionId,
        (comments[sessionId] ?? []).filter((c) => c.id !== commentId),
      );
      return true;
    } catch (error) {
      setError(sessionId, message(error, 'Could not delete the comment'));
      return false;
    }
  }

  /** Batch every open comment into one message to the agent. One send per chat at a time. */
  async function send(sessionId: string): Promise<ReviewCommentSendResult | null> {
    if (sending[sessionId]) return null;
    sending = { ...sending, [sessionId]: true };
    try {
      const body = await deps.request<{ data: ReviewCommentSendResult }>(
        sessionId,
        `${base(sessionId)}/send`,
        {
          method: 'POST',
        },
      );
      const result = body.data;
      const sent = new Set(result.commentIds);
      setComments(
        sessionId,
        (comments[sessionId] ?? []).map((c) =>
          sent.has(c.id) ? { ...c, sentBatchId: result.batchId } : c,
        ),
      );
      setError(sessionId, null);
      return result;
    } catch (error) {
      setError(sessionId, message(error, 'Could not send the comments to the agent'));
      return null;
    } finally {
      sending = { ...sending, [sessionId]: false };
    }
  }

  function handleUpdate(msg: WSMessage): void {
    const payload = msg.payload as Partial<ReviewCommentsUpdatedPayload> | undefined;
    const sessionId = msg.sessionId;
    if (!sessionId || !payload || !Array.isArray(payload.comments)) return;
    if (payload.sessionId && payload.sessionId !== sessionId) return;
    // The pushed list is newer than any request that started before it.
    bump(sessionId);
    loading = { ...loading, [sessionId]: false };
    setComments(sessionId, payload.comments);
  }

  return {
    comments(sessionId: string): ReviewComment[] {
      return comments[sessionId] ?? [];
    },
    open(sessionId: string): ReviewComment[] {
      return (comments[sessionId] ?? []).filter((c) => c.status === 'open');
    },
    forFile(sessionId: string, filePath: string, staged: boolean): ReviewComment[] {
      return (comments[sessionId] ?? []).filter(
        (c) => c.filePath === filePath && c.staged === staged,
      );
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
    clearError(sessionId: string): void {
      setError(sessionId, null);
    },
    load,
    add,
    resolve,
    remove,
    send,
    handleUpdate,
  };
}

export type ReviewCommentStore = ReturnType<typeof createReviewCommentStore>;
