import type { ComputerTarget } from '@koryphaios/shared';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { sessionStore } from '$lib/stores/sessions.svelte';
import { visibleInterval } from '$lib/utils/visible-interval';

interface LiveStatePayload {
  active?: boolean;
  sessionId?: string;
  target?: ComputerTarget;
  action?: string;
  updatedAt?: number;
}

function scopeKey(target: ComputerTarget | null): string {
  return target ? `${target.appId}\u0000${target.windowId}` : '';
}

/**
 * Whether computer use is being used right now, and on which window.
 *
 * The backend is the authority (it knows which chat is driving which window);
 * this store only mirrors it for the chat panel. Another chat's work is not
 * this chat's news, so the banner shows only for the active session.
 */
class ComputerUseLiveStore {
  active = $state(false);
  sessionId = $state('');
  target = $state<ComputerTarget | null>(null);
  action = $state('');
  stopping = $state(false);
  private poller: (() => void) | null = null;

  get visible(): boolean {
    return this.active && !!this.target && this.sessionId === sessionStore.activeSessionId;
  }

  /** One poller for the page; the interval pauses while the window is hidden. */
  start(): () => void {
    this.poller ??= visibleInterval(() => this.refresh(), 1000);
    void this.refresh();
    return this.poller;
  }

  async refresh(): Promise<void> {
    try {
      const response = await apiFetch(apiUrl('/api/v1/computer-use/live/state'));
      const payload = await parseJsonResponse<{ ok?: boolean; data?: LiveStatePayload }>(response);
      const data = payload.data;
      if (!payload.ok || !data) return;
      this.active = data.active === true;
      this.sessionId = data.sessionId ?? '';
      this.action = data.action ?? '';
      // Keep the window identity stable: re-rendering the preview restarts its
      // stream, and a one-second poll must not do that.
      const next = data.active === true ? (data.target ?? null) : null;
      if (scopeKey(next) !== scopeKey(this.target)) this.target = next;
    } catch {
      // A missed poll is not a state change; keep showing what was last true.
    }
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    try {
      await apiFetch(apiUrl('/api/v1/computer-use/stop'), { method: 'POST' });
      this.active = false;
      this.sessionId = '';
      this.target = null;
    } finally {
      this.stopping = false;
    }
  }
}

export const computerUseLive = new ComputerUseLiveStore();
