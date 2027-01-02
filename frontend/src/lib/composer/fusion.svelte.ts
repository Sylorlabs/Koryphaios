// Devin Fusion: ONE model whose composer edits two slots (lead + sidekick).
// When the selected model's def carries a `fusion` catalog the normal
// reasoning/speed/settings chips hide and two slot chips appear; the whole
// pairing matrix is vendor data, nothing is hard-coded.
//
// Selection persistence stays in CommandInput (it owns the chat-scoped
// restore path); this module owns the catalog projections, the slot menus,
// the vendor-repair on each edit, and the panel labels.

import type { FusionCatalog, FusionSelection } from '@koryphaios/shared';
import {
  adjustFusionSelection,
  availableSidekicks,
  fusionPairingKey,
  fusionSidekickSpeedLabel,
} from '@koryphaios/shared';
import { toastStore } from '$lib/stores/toast.svelte';
import { saveComposerPreference } from '$lib/stores/composer-preferences';
import { fusionEffortLabel, formatContextSize } from '$lib/utils/composer-format';

export type FusionStateDeps = {
  /** The fusion catalog of the currently selected model, if it is one. */
  catalog: () => FusionCatalog | undefined;
  /** Currently selected model value ("provider:model") for persistence. */
  selectedModel: () => string;
  onUserEdit?: () => void;
};

export function createFusionState(deps: FusionStateDeps) {
  let selection = $state<FusionSelection | null>(null);
  let adjustedNote = $state<string | null>(null);
  let slot1Open = $state(false);
  let slot2Open = $state(false);

  const leadDef = $derived(deps.catalog()?.leads.find((l) => l.id === selection?.lead));
  const sidekickDef = $derived(
    deps.catalog()?.sidekicks.find((sk) => sk.id === selection?.sidekick),
  );
  const availableSidekickIds = $derived(
    deps.catalog() && selection
      ? new Set(availableSidekicks(deps.catalog()!, selection.lead, selection.leadFast))
      : new Set<string>(),
  );
  const anyFastPairing = $derived(
    deps.catalog() && selection
      ? availableSidekicks(deps.catalog()!, selection.lead, true).length > 0
      : false,
  );
  const sidekickPriorityLabel = $derived(
    deps.catalog() && selection
      ? fusionSidekickSpeedLabel(selection.sidekick, selection.leadFast, deps.catalog()!)
      : null,
  );
  /** Whether the sidekick family has a `-priority` variant anywhere in the
   *  catalog — controls the read-only Fast row on the slot-2 panel. */
  const sidekickHasPriority = $derived.by(() => {
    const catalog = deps.catalog();
    if (!catalog || !selection) return false;
    const needle = `|${selection.sidekick}|`;
    return Object.keys(catalog.pairings).some(
      (key) => key.includes('|fast|') && key.endsWith(needle),
    );
  });
  const pairingMeta = $derived.by(() => {
    const catalog = deps.catalog();
    if (!catalog || !selection) return undefined;
    const cell =
      catalog.pairings[
        fusionPairingKey(
          selection.lead,
          selection.leadFast,
          selection.sidekick,
          selection.sidekickEffort,
        )
      ];
    if (!cell || cell[selection.leadEffort] === undefined) return undefined;
    return catalog.meta[
      fusionPairingKey(
        selection.lead,
        selection.leadFast,
        selection.sidekick,
        selection.sidekickEffort,
      )
    ];
  });

  /** Full chip text for tooltips/aria — survives the collapsed icon-only state. */
  function slotChipLabel(slot: 1 | 2): string {
    const sel = selection;
    if (!sel) return slot === 1 ? 'Fusion 1' : 'Fusion 2';
    if (slot === 1) {
      const parts = [leadDef?.name ?? sel.lead, fusionEffortLabel(sel.leadEffort)];
      if (sel.leadFast) parts.push('Fast');
      return `Fusion 1: ${parts.join(' · ')}`;
    }
    const parts = [sidekickDef?.name ?? sel.sidekick];
    if (sel.sidekickEffort) parts.push(fusionEffortLabel(sel.sidekickEffort));
    return `Fusion 2: ${parts.join(' · ')}`;
  }

  /** Footer line for a slot panel: "1M context · $4 in / $20 out per 1M",
   *  cached price only when the vendor reports one. */
  function metaSummary(): string | null {
    const meta = pairingMeta;
    if (!meta) return null;
    const parts = [`${formatContextSize(meta.contextWindow)} context`];
    if (meta.costPerMInputTokens !== undefined && meta.costPerMOutputTokens !== undefined) {
      parts.push(`$${meta.costPerMInputTokens} in / $${meta.costPerMOutputTokens} out per 1M`);
      if (meta.costPerMInputCached !== undefined) {
        parts.push(`$${meta.costPerMInputCached} cached`);
      }
    }
    return parts.join(' · ');
  }

  /** Apply one slot edit, letting the shared helper repair the pairing when
   *  the vendor doesn't offer the combination. */
  function applyChange(
    changed: 'lead' | 'leadFast' | 'sidekick' | 'sidekickEffort' | 'leadEffort',
    patch: Partial<FusionSelection>,
  ): void {
    const catalog = deps.catalog();
    if (!catalog || !selection) return;
    const adjusted = adjustFusionSelection(catalog, { ...selection, ...patch }, changed);
    selection = adjusted.selection;
    adjustedNote = adjusted.adjustedNote ?? null;
    if (adjusted.adjustedNote) toastStore.info(adjusted.adjustedNote);
    deps.onUserEdit?.();
  }

  function toggleSlot1(): void {
    slot1Open = !slot1Open;
    slot2Open = false;
  }

  function toggleSlot2(): void {
    slot2Open = !slot2Open;
    slot1Open = false;
  }

  function closeMenus(): void {
    slot1Open = false;
    slot2Open = false;
  }

  $effect(() => {
    const model = deps.selectedModel();
    // Same don't-overwrite race as the speed tier: only persist once the
    // catalog confirms this model IS the fusion model.
    if (!model || !deps.catalog() || !selection) return;
    saveComposerPreference(model, { fusion: selection });
  });

  return {
    get catalog() {
      return deps.catalog();
    },
    get selection() {
      return selection;
    },
    set selection(next: FusionSelection | null) {
      selection = next;
    },
    get adjustedNote() {
      return adjustedNote;
    },
    set adjustedNote(next: string | null) {
      adjustedNote = next;
    },
    get slot1Open() {
      return slot1Open;
    },
    get slot2Open() {
      return slot2Open;
    },
    get leadDef() {
      return leadDef;
    },
    get sidekickDef() {
      return sidekickDef;
    },
    get availableSidekickIds() {
      return availableSidekickIds;
    },
    get anyFastPairing() {
      return anyFastPairing;
    },
    get sidekickPriorityLabel() {
      return sidekickPriorityLabel;
    },
    get sidekickHasPriority() {
      return sidekickHasPriority;
    },
    slotChipLabel,
    metaSummary,
    applyChange,
    toggleSlot1,
    toggleSlot2,
    closeMenus,
  };
}

export type FusionState = ReturnType<typeof createFusionState>;
