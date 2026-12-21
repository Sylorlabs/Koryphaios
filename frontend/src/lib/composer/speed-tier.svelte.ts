// The speed control is data-driven: the vendor-confirmed faster serving tiers
// ship on the model's catalog entry, so the chip appears only for models that
// genuinely offer one and labels/descriptions come straight from the catalog
// (no provider-name conditionals).

import type { ModelSpeedTier } from '@koryphaios/shared';
import { saveComposerPreference } from '$lib/stores/composer-preferences';

export type SpeedTierDeps = {
  selectedModel: () => string;
  /** The live catalog's tier list for the selected model ([] when the model
   *  has no faster serving tier or the catalog has not landed). */
  tiers: () => ModelSpeedTier[];
};

export function createSpeedTier(deps: SpeedTierDeps) {
  let tier = $state<string | null>(null);
  let pendingLegacy = $state(false);
  let menuOpen = $state(false);

  const tiers = $derived(deps.tiers());
  const active = $derived(tiers.find((entry) => entry.id === tier));
  const label = $derived(active?.label ?? tiers[0]?.label ?? 'Fast');
  // Selectable options are Off plus one per tier. The dropdown only earns its
  // place with more than two of them (tiers.length > 1): with a single tier
  // the chip is a plain on/off toggle and clicking it is the whole interaction,
  // so there is no chevron and nothing for a menu to offer.
  const showMenu = $derived(tiers.length > 1);

  $effect(() => {
    const model = deps.selectedModel();
    // Never write over a stored choice while the catalog can't confirm this
    // model's tiers — a def that hasn't loaded yet would erase a saved tier.
    if (!model || tiers.length === 0) return;
    saveComposerPreference(model, { speedTier: tier });
  });

  // Re-resolve a tier restored before the catalog arrived: an unknown id is
  // not the user's intent, and a legacy `fastMode: true` maps onto the first
  // tier only once the model's real tier list is known.
  $effect(() => {
    const list = tiers;
    if (!deps.selectedModel() || list.length === 0) return;
    if (tier && !list.some((entry) => entry.id === tier)) tier = null;
    if (pendingLegacy) {
      pendingLegacy = false;
      tier ??= list[0].id;
    }
  });

  function cycle(): void {
    if (tiers.length === 0) return;
    const index = tiers.findIndex((entry) => entry.id === tier);
    tier = tiers[index + 1]?.id ?? null;
  }

  function select(next: string | null): void {
    tier = next;
    menuOpen = false;
  }

  return {
    get tier() {
      return tier;
    },
    set tier(next: string | null) {
      tier = next;
    },
    get pendingLegacy() {
      return pendingLegacy;
    },
    set pendingLegacy(next: boolean) {
      pendingLegacy = next;
    },
    get tiers() {
      return tiers;
    },
    get active() {
      return active;
    },
    get label() {
      return label;
    },
    get showMenu() {
      return showMenu;
    },
    get menuOpen() {
      return menuOpen;
    },
    set menuOpen(next: boolean) {
      menuOpen = next;
    },
    cycle,
    select,
  };
}

export type SpeedTier = ReturnType<typeof createSpeedTier>;
