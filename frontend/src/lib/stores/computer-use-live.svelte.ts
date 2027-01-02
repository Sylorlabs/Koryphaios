import type { ComputerTarget } from '@koryphaios/shared';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { sessionStore } from '$lib/stores/sessions.svelte';
import { visibleInterval } from '$lib/utils/visible-interval';

interface Activity {
  sessionId: string;
  target: ComputerTarget;
  action: string;
  updatedAt: number;
  interference?: { message: string };
}

interface LiveStatePayload extends Partial<Activity> {
  active?: boolean;
  activities?: Activity[];
  openChat?: { sessionId: string; requestedAt: number };
}

function scopeKey(target: ComputerTarget | null): string {
  return target ? `${target.appId}\u0000${target.windowId}` : '';
}

class ComputerUseLiveStore {
  active = $state(false);
  sessionId = $state('');
  target = $state<ComputerTarget | null>(null);
  action = $state('');
  interference = $state('');
  stopping = $state(false);
  private failedSession = $state('');
  private activities = $state.raw<Activity[]>([]);
  private openedAt = 0;
  private generation = 0;

  get visible(): boolean {
    return this.active && !!this.target && this.sessionId === sessionStore.activeSessionId;
  }

  browserOwner(tabId: string): string {
    return (
      this.activities.find(
        ({ target }) =>
          target.appId === 'koryphaios.workspace-browser' &&
          target.scope === 'browser-tab' &&
          target.windowId === tabId,
      )?.sessionId ?? ''
    );
  }

  openChat(sessionId: string) {
    if (sessionId) sessionStore.openSession(sessionId);
  }

  async setAccent(accent: string) {
    try {
      await apiFetch(apiUrl('/api/v1/computer-use/indicator'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accent }),
      });
    } catch {
      // The native panel can still use the system accent before desktop startup.
    }
  }

  start(): () => void {
    void this.refresh();
    return visibleInterval(() => this.refresh(), 1000);
  }

  async refresh(): Promise<void> {
    if (this.stopping) return;
    const generation = ++this.generation;
    try {
      const response = await apiFetch(apiUrl('/api/v1/computer-use/live/state'));
      const payload = await parseJsonResponse<{ ok?: boolean; data?: LiveStatePayload }>(response);
      const data = payload.data;
      if (!payload.ok || !data || generation !== this.generation) return;
      if (
        data.openChat &&
        data.openChat.requestedAt > this.openedAt &&
        '__TAURI_INTERNALS__' in window
      ) {
        this.openedAt = data.openChat.requestedAt;
        this.openChat(data.openChat.sessionId);
        void import('@tauri-apps/api/core')
          .then(({ invoke }) => invoke('show_main_window'))
          .catch(() => {});
      }
      this.activities = [...(data.activities ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);
      const current =
        this.activities.find((row) => row.sessionId === sessionStore.activeSessionId) ??
        (data.active ? data : undefined);
      this.active = !!current;
      this.sessionId = current?.sessionId ?? '';
      this.action = current?.action ?? '';
      this.interference = current?.interference?.message ?? '';
      // Keep identity stable so polling does not restart the preview stream.
      const next = current?.target ?? null;
      if (scopeKey(next) !== scopeKey(this.target)) this.target = next;
    } catch {
      // A missed poll is not a state change.
    }
  }

  stopError(sessionId: string) {
    return sessionId && this.failedSession === sessionId
      ? 'Could not stop computer use. Try again.'
      : '';
  }

  async stop(sessionId = this.sessionId): Promise<void> {
    if (this.stopping || !sessionId) return;
    this.generation++;
    this.failedSession = '';
    this.stopping = true;
    try {
      const response = await apiFetch(apiUrl('/api/v1/computer-use/stop-session'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
      if (!response.ok || !(await parseJsonResponse<{ ok?: boolean }>(response)).ok)
        throw new Error();
      this.activities = this.activities.filter((row) => row.sessionId !== sessionId);
      if (sessionId === this.sessionId) {
        this.active = false;
        this.sessionId = '';
        this.target = null;
      }
    } catch {
      this.failedSession = sessionId;
    } finally {
      this.stopping = false;
    }
  }
}

export const computerUseLive = new ComputerUseLiveStore();
