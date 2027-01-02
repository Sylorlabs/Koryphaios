import { invoke } from '@tauri-apps/api/core';
import type { BrowserTabAction, ComputerActionResult } from '@koryphaios/shared';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';

interface BrowserCommand {
  id: string;
  action: BrowserTabAction;
  origin: string;
  expiresAt: number;
}

export function connectWorkspaceBrowser(
  id: string,
  sessionId: string,
  windowId: string,
  page: URL,
): () => void {
  const identity = { sessionId, windowId, instanceId: crypto.randomUUID() };
  const controller = new AbortController();
  const { signal } = controller;

  function post(path: string, body: object, requestSignal?: AbortSignal) {
    return apiFetch(
      apiUrl(`/api/v1/computer-use/browser/${path}`),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Koryphaios-Session': sessionId },
        body: JSON.stringify({ ...identity, ...body }),
        signal: requestSignal,
      },
      10000,
    );
  }

  // A long poll wakes only for work or to renew the lease. It deliberately runs
  // with the app in the background so the person can use a different window.
  async function serve(): Promise<void> {
    while (!signal.aborted) {
      try {
        const response = await post('poll', { origin: page.origin, title: page.host }, signal);
        const payload = await parseJsonResponse<{ ok: boolean; data?: BrowserCommand }>(response);
        if (!payload.ok) throw new Error('Browser tab disconnected');
        const command = payload.data;
        if (!command) continue;
        signal.throwIfAborted();
        let result: ComputerActionResult | undefined;
        let error: string | undefined;
        try {
          result = await invoke<ComputerActionResult>('workspace_browser_action', { id, command });
        } catch (reason) {
          error = String(reason).slice(0, 512);
        }
        if (!signal.aborted) await post('result', { id: command.id, result, error }, signal);
      } catch {
        if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  void serve();
  return () => {
    controller.abort();
    void post('close', {}).catch(() => {});
  };
}
