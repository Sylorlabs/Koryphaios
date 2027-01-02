import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  active: '',
  deferFor: '',
  release: undefined as (() => void) | undefined,
  changes: new Map<string, unknown[]>(),
}));

vi.mock('$lib/demo-flags', () => ({
  PUBLIC_PREVIEW_MODEL: 'codex:gpt-6.3-astra',
  PUBLIC_PREVIEW_REASONING: 'medium',
  isPublicPreview: true,
}));
vi.mock('$lib/stores/auth.svelte', () => ({ authStore: { setUser: vi.fn() } }));
vi.mock('$lib/stores/providers.svelte', () => ({
  providersStore: { setProviderStatusList: vi.fn() },
}));
vi.mock('$lib/stores/project.svelte', () => ({ projectStore: { reconcile: vi.fn() } }));
vi.mock('$lib/stores/sessions.svelte', () => ({
  sessionStore: {
    sessions: ['pv-chart', 'pv-plan', 'pv-models'].map((id) => ({
      id,
      workingDirectory: '/demo/Northstar',
    })),
    get activeSessionId() {
      return state.active;
    },
    set activeSessionId(id: string) {
      state.active = id;
    },
    seedDemoSessions: (_sessions: unknown[], id: string) => {
      state.active = id;
    },
  },
}));
vi.mock('$lib/stores/feed.svelte', () => ({
  feedStore: {
    clearFeed: vi.fn(),
    addFeedEntryForSession: vi.fn(),
    accumulateFeedEntry: vi.fn(),
  },
}));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    setDemoSessionChanges: (id: string, changes: unknown[]) => {
      state.changes.set(id, changes);
    },
  },
}));
vi.mock('$lib/stores/fallback-chain.svelte', () => ({
  fallbackChainStore: { loadRoleChains: vi.fn(async () => {}) },
}));
// Keep the real checklist store and its per-owner request sequencing. Delay
// an already serialized sample response at the transport boundary, not the
// store's refresh method. No network or real backend is used.
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/api.svelte', () => ({
  apiFetch: (url: string, init?: RequestInit) => {
    const response = demoFetch(url, init);
    const owner = new Headers(init?.headers).get('X-Koryphaios-Session');
    if (state.deferFor !== owner) return Promise.resolve(response);
    state.deferFor = '';
    return new Promise<Response>((resolve) => {
      state.release = () => resolve(response);
    });
  },
}));

import {
  approvePreviewPlan,
  choosePreviewOption,
  disposePublicPreview,
  previewSend,
  publicPreview,
  resetPreview,
  seedPublicPreview,
  selectPreviewScenario,
  skipPreview,
  type PreviewScenarioId,
} from './public-preview.svelte';
import { demoFetch, getPreviewFallbackChain } from './demo-api';
import { checklistStore } from '$lib/stores/checklists.svelte';
import { feedStore } from '$lib/stores/feed.svelte';
import { saveComposerSessionState } from '$lib/stores/composer-session-state';
import { previewPreferenceStorage } from '$lib/utils/preview-preference-storage';

it('cancels deferred sample continuations and leaves completed sibling examples intact', async () => {
  vi.stubEnv('VITE_KORY_PUBLIC_PREVIEW', '1');
  previewPreferenceStorage()?.clear();
  vi.useFakeTimers();
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const select = async (scenario: PreviewScenarioId) => {
    const pending = selectPreviewScenario(scenario);
    await advance(200);
    await pending;
  };
  const pause = (sessionId: string) => {
    state.release = undefined;
    state.deferFor = sessionId;
  };
  const resume = () => {
    expect(state.release).toBeTypeOf('function');
    state.release?.();
    state.release = undefined;
  };
  const hasArtifact = (path: string) => demoFetch('/api/workspace/raw?path=' + path).status === 200;
  try {
    seedPublicPreview();
    await advance(200);
    await select('plan');
    previewSend();
    await advance(1800);
    expect(publicPreview.guide?.kind).toBe('choice');

    // Leave while the plan choice is waiting for a checklist refresh.
    pause('pv-plan');
    const choosing = choosePreviewOption('Visible rows');
    expect(state.release).toBeTypeOf('function');
    await select('chart');
    // Returning to the same session before resolution must not revive an old run.
    await select('plan');
    resume();
    await choosing;
    expect(publicPreview.scenario).toBe('plan');
    expect(publicPreview.status).toBe('stopped');
    expect(publicPreview.guide).toBeNull();

    // Interrupt chart completion after its three early checklist writes.
    await select('chart');
    expect(publicPreview.status).toBe('ready');
    previewSend();
    await advance(2700);
    const chartStatuses = () =>
      checklistStore.activeFor('pv-chart').flatMap((list) => list.items.map((item) => item.status));
    expect(chartStatuses().filter((status) => status === 'done')).toHaveLength(3);
    pause('pv-chart');
    await advance(60_000);
    expect(state.release).toBeTypeOf('function');
    await select('models');
    // The chart reset refresh runs even though the chart is no longer active.
    // Releasing the older, completed-item snapshot must not refill its cache.
    expect(chartStatuses()).toEqual(['pending', 'pending', 'pending', 'pending', 'pending']);
    resume();
    await advance(0);
    expect(chartStatuses()).toEqual(['pending', 'pending', 'pending', 'pending', 'pending']);
    expect(publicPreview.scenario).toBe('models');
    expect(publicPreview.status).toBe('ready');
    expect(hasArtifact('src/routes/dashboard/WeeklySignups.svelte')).toBe(false);
    expect(state.changes.get('pv-chart')).toEqual([]);

    // The stopped chart can be replayed and completed without restoring another run.
    await select('chart');
    expect(publicPreview.status).toBe('stopped');
    previewSend();
    await advance(60_000);
    expect(publicPreview.status).toBe('complete');
    expect(hasArtifact('src/routes/dashboard/WeeklySignups.svelte')).toBe(true);

    // Plan Skip must never count as approval. Interrupt the explicit approval
    // during its first refresh, then return to the completed chart.
    await select('plan');
    expect(publicPreview.status).toBe('stopped');
    previewSend();
    await advance(1800);
    await choosePreviewOption('Visible rows');
    expect(publicPreview.guide?.kind).toBe('approval');
    skipPreview();
    expect(publicPreview.guide?.kind).toBe('approval');
    expect(checklistStore.activeFor('pv-plan')).toHaveLength(2);
    pause('pv-plan');
    const approving = approvePreviewPlan();
    expect(state.release).toBeTypeOf('function');
    await select('chart');
    expect(checklistStore.activeFor('pv-plan')).toEqual([]);
    resume();
    await approving;
    // No revisit of the plan has refreshed its cache: only the explicit
    // departing-owner refresh can have invalidated the stale response.
    expect(checklistStore.activeFor('pv-plan')).toEqual([]);
    expect(publicPreview.scenario).toBe('chart');
    expect(publicPreview.status).toBe('complete');
    expect(hasArtifact('src/lib/exportRows.ts')).toBe(false);
    expect(hasArtifact('src/routes/dashboard/WeeklySignups.svelte')).toBe(true);

    // Run the plan deliberately, then reset only the selected chart.
    await select('plan');
    previewSend();
    await advance(1800);
    await choosePreviewOption('Visible rows');
    await approvePreviewPlan();
    await advance(10_000);
    expect(publicPreview.status).toBe('complete');
    expect(hasArtifact('src/lib/exportRows.ts')).toBe(true);
    await select('chart');
    await resetPreview();
    expect(publicPreview.status).toBe('ready');
    expect(hasArtifact('src/routes/dashboard/WeeklySignups.svelte')).toBe(false);
    expect(hasArtifact('src/lib/exportRows.ts')).toBe(true);
    await select('plan');
    expect(publicPreview.status).toBe('complete');

    // The model example uses this chat's exact sample selection, not Astra
    // hardcoded or another chat's selection. The route is frozen at Send.
    saveComposerSessionState('pv-chart', {
      model: 'codex:gpt-6.3-astra',
      reasoningLevel: 'medium',
    });
    saveComposerSessionState('pv-models', { model: 'codex:gpt-6.2-sol', reasoningLevel: 'high' });
    await select('models');
    const initial = getPreviewFallbackChain('pv-models');
    const saveChain = (steps: typeof initial.steps, rateLimit: boolean) =>
      demoFetch('/api/sessions/pv-models/fallback-chain', {
        method: 'PUT',
        body: JSON.stringify({
          chain: { ...initial, steps, triggers: { ...initial.triggers, rateLimit } },
        }),
      });
    expect(
      saveChain(
        [
          { provider: 'codex', model: 'gpt-6.2-sol' },
          { provider: 'unknown', model: 'not-in-sample-catalog' },
          { provider: 'openai', model: 'gpt-6.1-terra', reasoningLevel: 'high' },
        ],
        true,
      ).status,
    ).toBe(200);
    const appended = vi.mocked(feedStore.addFeedEntryForSession);
    const modelTexts = () =>
      appended.mock.calls.filter(([owner]) => owner === 'pv-models').map(([, entry]) => entry.text);
    appended.mockClear();
    previewSend();
    await advance(900);
    expect(modelTexts()).toContain(
      "Simulated rate limit for GPT-6.2 Sol via Codex CLI (high reasoning). Checking this chat's fallback order.",
    );
    expect(modelTexts().join(' ')).not.toContain('GPT-6.3 Astra');
    // Edits after sending must not change the current simulated route.
    saveComposerSessionState('pv-models', { model: 'openai:gpt-6.2-astra', reasoningLevel: 'low' });
    expect(saveChain([{ provider: 'claude', model: 'claude-fable-5-2' }], true).status).toBe(200);
    await advance(900);
    expect(modelTexts()).toContain(
      'Continuing the sample review with GPT-6.1 Terra via OpenAI (high reasoning).',
    );
    expect(modelTexts().join(' ')).not.toContain('not-in-sample-catalog');
    // Skip during streaming rebuilds the exact frozen result, not one more
    // answer appended to the partial transcript or the edited fallback choice.
    appended.mockClear();
    skipPreview();
    expect(publicPreview.status).toBe('complete');
    expect(modelTexts().filter((text) => text?.startsWith('The bars show the trend'))).toHaveLength(
      1,
    );
    expect(modelTexts()).toContain(
      'Sample review completed with GPT-6.1 Terra via OpenAI (high reasoning).',
    );
    expect(modelTexts().join(' ')).not.toContain('Claude Fable 5.2');

    await resetPreview();
    expect(saveChain([{ provider: 'claude', model: 'claude-fable-5-2' }], false).status).toBe(200);
    appended.mockClear();
    previewSend();
    await advance(1800);
    expect(publicPreview.status).toBe('error');
    expect(modelTexts()).toContain(
      'Rate-limit fallback is off for this sample. Enable it and replay to demonstrate a fallback.',
    );
    expect(modelTexts().join(' ')).not.toContain('Sample review completed');
  } finally {
    state.release?.();
    disposePublicPreview();
    vi.useRealTimers();
    previewPreferenceStorage()?.clear();
    vi.unstubAllEnvs();
  }
});
