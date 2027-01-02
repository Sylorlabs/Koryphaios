// The service-mode control uses the tiers and defaults reported in the
// selected model's catalog entry.

import type { ModelSpeedTier } from '@koryphaios/shared';
import { saveComposerPreference } from '$lib/stores/composer-preferences';

export type SpeedTierDeps = {
  selectedModel: () => string;
  onUserEdit?: () => void;
  /** An omitted list is unresolved metadata. An empty list is an explicit
   * verdict that this model/account has no alternate service mode. */
  tiers: () => ModelSpeedTier[] | undefined;
};

export function createSpeedTier(deps: SpeedTierDeps) {
  let tier = $state<string | null>(null);
  let pendingLegacy = $state(false);
  let menuOpen = $state(false);

  const catalog = $derived(deps.tiers());
  const tiers = $derived(catalog?.filter((entry) => !entry.default) ?? []);
  const defaultTier = $derived(catalog?.find((entry) => entry.default));
  const defaultLabel = $derived(defaultTier?.label ?? 'Provider default');
  const active = $derived(tiers.find((entry) => entry.id === tier));
  const label = $derived(active?.label ?? defaultTier?.label ?? tiers[0]?.label ?? defaultLabel);
  // A single override can be toggled directly. An explicit reported default
  // can appear in the menu alongside alternative modes and their descriptions.
  const showMenu = $derived(tiers.length > 1 || (tiers.length === 1 && !!defaultTier));

  $effect(() => {
    const model = deps.selectedModel();
    // Never write over a stored choice while the catalog can't confirm this
    // model's tiers — a def that hasn't loaded yet would erase a saved tier.
    if (!model || !catalog) return;
    saveComposerPreference(model, { speedTier: tier });
  });

  // Re-resolve a tier restored before the catalog arrived: an unknown id is
  // not the user's intent, and a legacy `fastMode: true` maps onto the first
  // tier only once the model's real tier list is known.
  $effect(() => {
    const list = tiers;
    if (!showMenu) menuOpen = false;
    if (!deps.selectedModel() || !catalog) return;
    if (tier && defaultTier?.id === tier) pendingLegacy = false;
    if (tier && !list.some((entry) => entry.id === tier)) {
      tier = null;
      menuOpen = false;
    }
    if (pendingLegacy) {
      pendingLegacy = false;
      if (list.length > 0) tier ??= list[0].id;
    }
  });

  function cycle(): void {
    if (tiers.length === 0) return;
    const index = tiers.findIndex((entry) => entry.id === tier);
    tier = tiers[index + 1]?.id ?? null;
    deps.onUserEdit?.();
  }

  function select(next: string | null): void {
    tier = next;
    menuOpen = false;
    deps.onUserEdit?.();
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
    get defaultLabel() {
      return defaultLabel;
    },
    get defaultTier() {
      return defaultTier;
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
