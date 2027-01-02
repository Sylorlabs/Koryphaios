// Model settings: provider-reported tunable parameters, already filtered to
// what this adapter actually sends. The chip renders only when the model
// declares at least one, and only overridden keys ever reach the request.

import type {
  ModelParameterDef,
  ModelParameterKey,
  ModelParameterValues,
} from '@koryphaios/shared';
import { sanitizeModelParameterValues } from '@koryphaios/shared';
import { saveComposerPreference } from '$lib/stores/composer-preferences';

export type ModelParametersDeps = {
  selectedModel: () => string;
  onUserEdit?: () => void;
  /** The live catalog's parameter list for the selected model ([] when the
   *  model declares none or the catalog has not landed). */
  defs: () => ModelParameterDef[];
};

export function createModelParameters(deps: ModelParametersDeps) {
  let values = $state<ModelParameterValues>({});
  const defs = $derived(deps.defs());
  const sanitized = $derived(sanitizeModelParameterValues(defs, values));
  const overrideCount = $derived(Object.keys(sanitized).length);
  let menuOpen = $state(false);

  $effect(() => {
    const model = deps.selectedModel();
    // Never write over stored overrides while the catalog can't confirm this
    // model's parameter list — same race as the speed tier.
    if (!model || defs.length === 0) return;
    saveComposerPreference(model, { modelParameters: values });
  });

  function set(key: ModelParameterKey, value: number | string): void {
    values = { ...values, [key]: value };
    deps.onUserEdit?.();
  }

  function reset(key: ModelParameterKey): void {
    const next = { ...values };
    delete next[key];
    values = next;
    deps.onUserEdit?.();
  }

  function resetAll(): void {
    values = {};
    deps.onUserEdit?.();
  }

  function number(def: ModelParameterDef): number {
    const v = sanitized[def.key];
    if (typeof v === 'number') return v;
    if (typeof def.default === 'number') return def.default;
    return def.min ?? 0;
  }

  /** The value as the slider readout shows it — the override or, when unset,
   *  the default in the same numeric format. */
  function formattedValue(def: ModelParameterDef): string {
    const v = number(def);
    return def.kind === 'float' ? v.toFixed(2) : String(Math.round(v));
  }

  /** Hover copy for parameters whose names are easy to confuse (verbosity vs
   *  reasoning effort) or whose unset state is not obvious. */
  function hint(def: ModelParameterDef): string {
    switch (def.key) {
      case 'max_tokens':
        return "Caps how many tokens the model may generate in one reply. With Force max off, the model's own maximum is used (∞).";
      case 'seed':
        return 'Makes sampling repeatable: the same prompt and seed tend to produce the same output. Some providers ignore it.';
      case 'verbosity':
        return 'Controls how long and detailed replies are. It is not reasoning effort: verbosity changes the answer, while thinking controls how much the model deliberates before answering.';
      default:
        return def.description;
    }
  }

  return {
    get values() {
      return values;
    },
    set values(next: ModelParameterValues) {
      values = next;
    },
    get defs() {
      return defs;
    },
    get sanitized() {
      return sanitized;
    },
    get overrideCount() {
      return overrideCount;
    },
    get menuOpen() {
      return menuOpen;
    },
    set menuOpen(next: boolean) {
      menuOpen = next;
    },
    set,
    reset,
    resetAll,
    number,
    formattedValue,
    hint,
  };
}

export type ModelParameters = ReturnType<typeof createModelParameters>;
