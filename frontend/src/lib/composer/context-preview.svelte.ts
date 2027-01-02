// Context preview for the composer: the backend model-preview round trip that
// seeds the session's context-usage readout, the abort/generation guards that
// keep a stale response from overwriting a newer selection, and the
// session-scoped optimistic image count that keeps image admission honest
// between turns.

import { onDestroy } from 'svelte';
import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import type { ManagerContextPreview } from '$lib/stores/agents.svelte';
import { sessionStore } from '$lib/stores/sessions.svelte';
import { wsStore } from '$lib/stores/websocket.svelte';
import { parseProviderModelSelection } from '$lib/utils/model-config';

export type ContextImagePreview = {
  sessionId: string;
  imageCount: number;
};

export type ContextPreviewDeps = {
  sessionId?: () => string;
  selectedModel: () => string;
  /** The model picker's catalog; a late `contextWindow` discovery re-fires the
   * preview so a live limit replaces the catalog fallback. */
  availableModels: () => Array<{ value: string; contextWindow?: number }>;
  providerNames: () => string[];
  managerSelected: () => boolean;
  disablePreviewRequests: () => boolean;
};

export function createContextPreview(deps: ContextPreviewDeps) {
  const resolveSessionId = () => deps.sessionId?.() ?? sessionStore.activeSessionId;
  let lastKey = $state('');
  let imagePreview = $state<ContextImagePreview | null>(null);
  let abortController: AbortController | null = null;
  let generation = 0;

  onDestroy(() => abortController?.abort());

  async function previewSelectedModelContext(value: string) {
    const sid = resolveSessionId();
    if (!sid || !value) return;
    const managerSelected = deps.managerSelected();
    if (imagePreview?.sessionId !== sid) imagePreview = null;
    const thisGeneration = ++generation;
    const target = deps.availableModels().find((m) => m.value === value);
    const { provider, model } = parseProviderModelSelection(value, deps.providerNames());
    abortController?.abort();
    if (!provider || !model) return;
    abortController = new AbortController();
    const controller = abortController;
    // A worker's pinned model never owns the manager's context meter.
    if (managerSelected)
      wsStore.beginManagerContextPreview(sid, provider, model, target?.contextWindow);
    if (deps.disablePreviewRequests()) return;
    if (provider && model) {
      // listModels() starts provider/CLI discovery in the background. Recheck
      // a few times so a live limit replaces the catalog fallback as soon as
      // discovery lands, without requiring another model change or message.
      for (const delay of [0, 1_000, 3_000, 6_000]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        if (
          thisGeneration !== generation ||
          resolveSessionId() !== sid ||
          deps.selectedModel() !== value
        )
          return;
        try {
          const response = await apiFetch(apiUrl(`/api/sessions/${sid}/context/model-preview`), {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'X-Koryphaios-Session': sid },
            body: JSON.stringify({ model, provider }),
            signal: controller.signal,
          });
          const result = (await response.json()) as {
            error?: string;
            usage?: ManagerContextPreview & {
              contextSource?: 'live' | 'catalog' | 'alias';
              hasImageAttachments?: boolean;
              imageAttachmentCount?: number;
            };
          };
          if (!response.ok || !result.usage) {
            throw new Error(result.error || `Context preview failed (${response.status})`);
          }
          if (
            thisGeneration !== generation ||
            resolveSessionId() !== sid ||
            deps.selectedModel() !== value
          )
            return;
          imagePreview = {
            sessionId: sid,
            imageCount:
              typeof result.usage?.imageAttachmentCount === 'number'
                ? result.usage.imageAttachmentCount
                : result.usage?.hasImageAttachments
                  ? 1
                  : 0,
          };
          if (managerSelected && deps.managerSelected()) {
            wsStore.applyManagerContextPreview(sid, provider, model, result.usage);
          }
          if (result.usage?.contextSource === 'live' || result.usage?.contextSource === 'alias')
            return;
        } catch (err: unknown) {
          if (controller.signal.aborted) return;
          console.debug(
            'Context preview request failed:',
            err instanceof Error ? err.message : String(err),
          );
          // Keep the current value and allow the next discovery recheck.
        }
      }
    }
  }

  // Also preview a model restored from local storage, or when a new session
  // becomes active. Previously context metadata only appeared after the first
  // message unless the user manually changed the picker during that session.
  $effect(() => {
    const sid = resolveSessionId();
    const model = deps.selectedModel();
    const managerSelected = deps.managerSelected();
    // The composer may briefly have no model while restoring a chat. The meter
    // is already session-scoped, so keep that chat's saved reading intact.
    if (!sid || !model) {
      const key = `${sid}:none:${managerSelected}`;
      if (key === lastKey) return;
      lastKey = key;
      imagePreview = null;
      generation++;
      abortController?.abort();
      return;
    }
    // Track catalog changes so a late provider discovery can replace an
    // initially unknown window with verified metadata.
    const targetWindow = deps.availableModels().find((m) => m.value === model)?.contextWindow ?? 0;
    const key = `${sid}:${model}:${targetWindow}:${managerSelected}`;
    if (key === lastKey) return;
    lastKey = key;
    void previewSelectedModelContext(model);
  });

  return {
    get imagePreview() {
      return imagePreview;
    },
    setImagePreview(preview: ContextImagePreview | null) {
      imagePreview = preview;
    },
    /** Bump the epoch so a preview started before this turn cannot overwrite
     * the optimistic post-send image count with an older database snapshot. */
    invalidate() {
      generation++;
    },
  };
}

export type ContextPreview = ReturnType<typeof createContextPreview>;
