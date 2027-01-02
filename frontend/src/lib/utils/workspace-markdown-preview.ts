import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';

export async function requestMarkdownPreview(
  path: string,
  sessionId: string,
  callbacks: { getActiveSession: () => string; onFile: (file: File) => void },
): Promise<void> {
  const response = await apiFetch(apiUrl('/api/workspace/markdown-preview'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Koryphaios-Session': sessionId },
    body: JSON.stringify({ path }),
  });
  const payload = await parseJsonResponse<{
    ok: boolean;
    error?: string;
    data?: { name: string; content: string };
  }>(response);
  if (callbacks.getActiveSession() !== sessionId) return;
  if (!response.ok || !payload?.ok || !payload.data) {
    throw new Error(payload?.error ?? 'Could not preview Markdown.');
  }
  callbacks.onFile(new File([payload.data.content], payload.data.name, { type: 'text/markdown' }));
}

/** Bind a link to its enclosing chat, not to whichever main chat happens to
 * be selected. Refuse a late answer after the host/side view was retired. */
export function markdownPreviewOwner(
  anchor: HTMLElement,
  getHostSession: () => string,
): () => string {
  const host = getHostSession();
  const pane = anchor.closest<HTMLElement>('[data-kory-preview-session]');
  const source = pane?.dataset.koryPreviewSession || host;
  return () => {
    if (!host || getHostSession() !== host || !anchor.isConnected) return '';
    if (
      pane &&
      (!pane.isConnected || pane.hidden || pane.inert || pane.dataset.koryPreviewSession !== source)
    )
      return '';
    return source;
  };
}
