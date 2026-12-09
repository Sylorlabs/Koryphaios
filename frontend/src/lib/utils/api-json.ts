// JSON request helper for chat-scoped routes. It pins the chat header to the
// chat the caller names, so a request started for one chat is never routed by
// whichever chat happens to be open, and turns `{ ok: false }` bodies and
// non-2xx statuses into a typed error carrying the HTTP status.

import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';

export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

export async function requestSessionJson<T>(
  sessionId: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (sessionId && !headers.has('X-Koryphaios-Session'))
    headers.set('X-Koryphaios-Session', sessionId);
  if (typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await apiFetch(apiUrl(path), { ...init, headers });
  const body = await parseJsonResponse<Record<string, unknown>>(response);
  if (!response.ok || body?.ok === false) {
    const message =
      typeof body?.error === 'string' && body.error
        ? body.error
        : `Request failed (${response.status})`;
    throw new ApiRequestError(
      message,
      response.status,
      typeof body?.code === 'string' ? body.code : undefined,
    );
  }
  return body as T;
}
