// Freebuff pricing surface for the composer: the account snapshot poll that
// feeds the picker's balance row and per-model rate labels, and the live
// countdown for this session's active Freebuff turn.
//
// The account endpoint is separate from the model catalog: the catalog's own
// reported costs back the rate labels while the account refresh is in flight.

import { onMount } from 'svelte';
import type { FreebuffAccountSnapshot } from '@koryphaios/shared';
import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { sessionStore } from '$lib/stores/sessions.svelte';
import { wsStore } from '$lib/stores/websocket.svelte';
import { formatFreebuffTurnRemaining, formatFreebucks } from '$lib/utils/composer-format';
import { freebuffBaseRate, freebuffRateMultiplier } from '$lib/utils/freebuff-pricing';
import { parseProviderModelSelection } from '$lib/utils/model-config';

type FreebuffModelDef = {
  id?: string;
  name?: string;
  accountId?: string;
  apiModelId?: string;
  freebuckCost?: number;
};

export type FreebuffAccountRow = {
  accountId: string;
  label: string;
  snapshot: FreebuffAccountSnapshot;
  turn?: {
    accountId: string;
    sessionId: string;
    role: string;
    startedAt: number;
    deadlineAt: number;
  } | null;
};

export type FreebuffDeps = {
  providerNames: () => string[];
  /** The model picker's catalog (for the catalog-cost rate baseline). */
  availableModels: () => Array<{ provider: string; freebuckCost?: number }>;
  findModelDef: (provider: string, model: string | undefined) => FreebuffModelDef | undefined;
};

export function createFreebuff(deps: FreebuffDeps) {
  let accountRows = $state<FreebuffAccountRow[]>([]);
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let refreshInFlight: Promise<void> | null = null;

  async function refresh(): Promise<void> {
    if (refreshInFlight) return refreshInFlight;
    if (!wsStore.providers.some((provider) => provider.name === 'freebuff' && provider.enabled)) {
      accountRows = [];
      return;
    }
    refreshInFlight = (async () => {
      try {
        const response = await apiFetch(apiUrl('/api/providers/freebuff/account'));
        const payload = (await response.json()) as {
          ok?: boolean;
          data?: FreebuffAccountRow[];
        };
        if (response.ok && payload.ok === true && Array.isArray(payload.data)) {
          accountRows = payload.data;
        }
      } catch {
        // The model picker remains usable if the separate balance read is offline.
      } finally {
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  }

  // Poll more often than the backend's 30s account cache so we pick up the
  // first fresh snapshot promptly without forcing extra provider requests.
  onMount(() => {
    void refresh();
    refreshTimer = setInterval(() => void refresh(), 15_000);
    return () => {
      if (refreshTimer) clearInterval(refreshTimer);
      if (tickTimer) clearInterval(tickTimer);
    };
  });

  // Live countdown for this session's active Freebuff turn. The backend stamps
  // the real abort deadline; the 15s poll picks the row up and the 1s tick
  // keeps the label honest. The row disappears on terminal state because the
  // provider drops it when the slot is released.
  let tickNow = $state(Date.now());
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  const activeTurn = $derived(
    accountRows
      .map((row) => row.turn)
      .find(
        (turn) =>
          turn != null &&
          turn.sessionId === sessionStore.activeSessionId &&
          turn.deadlineAt > tickNow,
      ) ?? null,
  );
  $effect(() => {
    if (activeTurn && !tickTimer) {
      tickNow = Date.now();
      tickTimer = setInterval(() => (tickNow = Date.now()), 1_000);
    } else if (!activeTurn && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  });
  const turnCountdown = $derived(
    activeTurn ? formatFreebuffTurnRemaining(activeTurn.deadlineAt - tickNow) : null,
  );

  function snapshotForModel(modelId: string | undefined): FreebuffAccountSnapshot | undefined {
    const accountId = modelId ? deps.findModelDef('freebuff', modelId)?.accountId : undefined;
    return (
      accountId
        ? accountRows.find((row) => row.accountId === accountId)
        : accountRows[0]
    )?.snapshot;
  }

  /** Preserve the provider's live per-model information in the picker. The
   * account endpoint supplies this through `hours.prices`; the model catalog
   * carries the same value while the separate account refresh is in flight. */
  function providerRateForSelection(
    value: string,
    fallback: number | undefined,
  ): number | undefined {
    const { model } = parseProviderModelSelection(value, deps.providerNames());
    const definition = deps.findModelDef('freebuff', model ?? '');
    const prices = snapshotForModel(model)?.hours?.prices;
    const normalize = (input: string) => input.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (prices) {
      const candidates = [model, definition?.id, definition?.apiModelId, definition?.name]
        .filter((id): id is string => !!id)
        .flatMap((id) => [id, id.slice(id.lastIndexOf(':') + 1)])
        .flatMap((id) => [id, id.replace(/^freebuff\/catalog-/, '')]);
      const candidateSet = new Set(candidates);
      for (const id of candidateSet) {
        const rate = prices[id];
        if (rate !== undefined) return rate;
      }
      const normalizedCandidates = new Set(candidates.map(normalize).filter(Boolean));
      const exactMatches = Object.entries(prices).filter(([key]) =>
        normalizedCandidates.has(normalize(key)),
      );
      if (exactMatches.length === 1) return exactMatches[0][1];
      if (exactMatches.length > 1) {
        // Prefer the first unambiguous key if several normalized forms collide.
        const unique = exactMatches[0];
        if (exactMatches.every(([key]) => key === unique[0])) return unique[1];
      }
      const fuzzyMatches = Object.entries(prices).filter(([key]) => {
        const normalizedKey = normalize(key);
        return [...normalizedCandidates].some(
          (candidate) =>
            candidate.length > 0 &&
            (normalizedKey.includes(candidate) || candidate.includes(normalizedKey)),
        );
      });
      if (fuzzyMatches.length === 1) return fuzzyMatches[0][1];
    }
    return definition?.freebuckCost ?? fallback;
  }

  /** The account's 1x baseline, from the live rate table when the account
   * refresh has landed, otherwise from the catalog's own reported costs. */
  function rateBase(): number | undefined {
    const accountRates = accountRows
      .map((row) => freebuffBaseRate(row.snapshot.hours?.prices))
      .filter((rate): rate is number => rate !== undefined);
    if (accountRates.length > 0) return Math.min(...accountRates);
    const catalogCosts = deps
      .availableModels()
      .filter((model) => model.provider === 'freebuff')
      .map((model) => model.freebuckCost)
      .filter((cost): cost is number => cost !== undefined && Number.isFinite(cost) && cost > 0);
    return catalogCosts.length > 0 ? Math.min(...catalogCosts) : undefined;
  }

  /** The model's cost relative to the 1x model, as a bare "Nx" figure. */
  function formatProviderRate(value: number | undefined): string | undefined {
    const multiplier = freebuffRateMultiplier(value, rateBase());
    if (multiplier === undefined) return undefined;
    if (multiplier === 0) return 'Free';
    const rounded = Math.round(multiplier * 10) / 10;
    return `${formatFreebucks(rounded)}x`;
  }

  return {
    get accountRows() {
      return accountRows;
    },
    get turnCountdown() {
      return turnCountdown;
    },
    refresh,
    snapshotForModel,
    providerRateForSelection,
    formatProviderRate,
  };
}

export type Freebuff = ReturnType<typeof createFreebuff>;
