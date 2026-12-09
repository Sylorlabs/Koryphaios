// App instances of the review-loop stores (inline comments, pull request
// status) and the hunk action API, wired to the backend and the realtime bus.

import type {
  GitFileHunks,
  GitHunkAction,
  GitHunkActionRequest,
  GitHunkActionResult,
} from '@koryphaios/shared';
import { ApiRequestError, requestSessionJson } from '$lib/utils/api-json';
import { createReviewCommentStore } from './review-comments.svelte';
import { createPullRequestStore } from './pull-request-status.svelte';
import { onRealtimeEvent } from './realtime-bus';

export const reviewCommentStore = createReviewCommentStore({ request: requestSessionJson });
export const pullRequestStore = createPullRequestStore({ request: requestSessionJson });

onRealtimeEvent('session.review_comments', (msg) => reviewCommentStore.handleUpdate(msg));
onRealtimeEvent('session.pull_request_status', (msg) => pullRequestStore.handleUpdate(msg));

export type HunkRequest = <T>(sessionId: string, path: string, init?: RequestInit) => Promise<T>;

/** The file changed since its diff was rendered; the caller must refresh and re-pick. */
export class HunkConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HunkConflictError';
  }
}

export async function fetchFileHunks(
  sessionId: string,
  file: string,
  staged: boolean,
  request: HunkRequest = requestSessionJson,
): Promise<GitFileHunks> {
  const body = await request<{ data: GitFileHunks }>(
    sessionId,
    `/api/sessions/${encodeURIComponent(sessionId)}/git/hunks?file=${encodeURIComponent(file)}&staged=${staged}`,
  );
  return body.data;
}

export async function actOnHunk(
  sessionId: string,
  action: GitHunkAction,
  hunk: GitHunkActionRequest,
  request: HunkRequest = requestSessionJson,
): Promise<GitHunkActionResult> {
  try {
    const body = await request<{ data: GitHunkActionResult }>(
      sessionId,
      `/api/sessions/${encodeURIComponent(sessionId)}/git/hunks/${action}`,
      { method: 'POST', body: JSON.stringify(hunk) },
    );
    return body.data;
  } catch (error) {
    if ((error as { status?: number })?.status === 409) {
      throw new HunkConflictError(
        error instanceof Error && error.message
          ? error.message
          : 'The file changed since this diff was shown.',
      );
    }
    throw error;
  }
}

export { ApiRequestError };
