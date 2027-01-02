<script module lang="ts">
  /** Past this many steps the step list scrolls inside its own area. */
  export const FALLBACK_LIST_SCROLL_THRESHOLD = 6;
</script>

<script lang="ts">
  /**
   * Edits one fallback chain: an ordered, unlimited (≤50) list of models that
   * run after the primary model fails, plus when to hop and when to return.
   * Every change saves itself; the caller decides where it is saved. `onSave`
   * is bound when the editor mounts, so key the editor by its scope.
   */
  import { tick, untrack, type Snippet } from 'svelte';
  import GripVertical from 'lucide-svelte/icons/grip-vertical';
  import ArrowUp from 'lucide-svelte/icons/arrow-up';
  import ArrowDown from 'lucide-svelte/icons/arrow-down';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import Plus from 'lucide-svelte/icons/plus';
  import X from 'lucide-svelte/icons/x';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import CircleAlert from 'lucide-svelte/icons/circle-alert';
  import {
    FALLBACK_CHAIN_MAX_STEPS,
    FALLBACK_REASONING_LEVELS,
    buildReasoningConfigFromLevels,
    createEmptyFallbackChain,
    fallbackStepKey,
    type FallbackChain,
    type FallbackReasoningLevel,
    type FallbackReturnToPrimary,
    type FallbackStep,
    type FallbackTriggers,
  } from '@koryphaios/shared';
  import ProviderIcon from '$lib/components/icons/ProviderIcon.svelte';
  import KorySelect from '$lib/components/KorySelect.svelte';
  import SettingsSwitch from '$lib/components/SettingsSwitch.svelte';
  import ModelPickerMenu from '$lib/components/ModelPickerMenu.svelte';
  import FallbackStepStatusChip from './FallbackStepStatusChip.svelte';
  import {
    cloneChain,
    type DescribedFallbackChain,
    type FallbackSaveResult,
    type FallbackStepDisplayStatus,
  } from '$lib/stores/fallback-chain.svelte';
  import { providerDisplayLabel, type ModelPickerOption } from '$lib/utils/model-picker-options';
  import { formatShortcut } from '$lib/utils/platform';

  interface Props {
    /** The saved chain for this scope; null/undefined means none saved. */
    chain: DescribedFallbackChain | null | undefined;
    options: ModelPickerOption[];
    /** The model the chain falls back from, shown above step 1. */
    primary?: { label: string; provider?: string; value?: string } | null;
    /** 0-based step the chat is running on after a hop. */
    activeStepIndex?: number;
    onSave: (chain: FallbackChain) => Promise<FallbackSaveResult>;
    onClear?: () => Promise<FallbackSaveResult>;
    clearLabel?: string;
    /** Rendered inside the sticky header, above the list. */
    header?: Snippet;
    /** One line under the header explaining where this chain applies. */
    hint?: string;
    providerLabel?: (provider: string) => string;
    triggersExpanded?: boolean;
    /** Constrain the editor to its container's height (popover use). */
    fill?: boolean;
  }

  let {
    chain,
    options,
    primary = null,
    activeStepIndex,
    onSave,
    onClear,
    clearLabel = 'Clear',
    header,
    hint,
    providerLabel = providerDisplayLabel,
    triggersExpanded = false,
    fill = false,
  }: Props = $props();

  type Row = { id: number; step: FallbackStep };
  let nextRowId = 0;

  const REASON_SWITCHES: { key: keyof FallbackTriggers; label: string; description: string }[] = [
    { key: 'usageLimit', label: 'Usage limit', description: 'The plan or credits ran out.' },
    { key: 'rateLimit', label: 'Rate limit', description: 'The provider asked to slow down.' },
    { key: 'providerError', label: 'Provider error', description: 'The provider failed the request.' },
    { key: 'timeout', label: 'Timeout', description: 'The model stopped responding.' },
  ];
  const RETURN_OPTIONS = [
    { value: 'next_turn', label: 'On the next message', description: 'Each new message starts on the primary model.' },
    { value: 'after_reset', label: 'After the limit resets', description: 'Stay on the fallback until the primary’s limit resets.' },
    { value: 'never', label: 'Never', description: 'Stay on the fallback for the rest of this chat.' },
  ];

  function chainSignature(value: FallbackChain | null | undefined): string {
    const c = value ?? createEmptyFallbackChain();
    return JSON.stringify([
      c.steps.map((s) => [s.provider, s.model, s.reasoningLevel ?? '', s.label ?? '']),
      c.triggers,
      c.returnToPrimary,
    ]);
  }

  function rowsOf(value: FallbackChain | null | undefined): Row[] {
    return (value?.steps ?? []).map((step) => ({ id: nextRowId++, step: { ...step } }));
  }

  const initial = untrack(() => chain);
  let rows = $state<Row[]>(rowsOf(initial));
  let triggers = $state<FallbackTriggers>({ ...(initial ?? createEmptyFallbackChain()).triggers });
  let returnToPrimary = $state<FallbackReturnToPrimary>(
    (initial ?? createEmptyFallbackChain()).returnToPrimary,
  );
  let savedSignature = $state(chainSignature(initial));
  let saving = $state(false);
  let savedOnce = $state(false);
  // Bound once: a save still queued when the scope changes must land in the
  // scope it was edited in.
  const persist = untrack(() => onSave);
  let error = $state<string | null>(null);
  let errorStepIndex = $state<number | undefined>(undefined);
  let pickerOpen = $state(false);
  let optionsOpen = $state(untrack(() => triggersExpanded));
  let dragFrom = $state<number | null>(null);
  let dragOver = $state<number | null>(null);
  let announcement = $state('');
  let listEl = $state<HTMLOListElement>();

  function draftChain(): FallbackChain {
    return {
      steps: rows.map((row) => ({ ...row.step })),
      triggers: { ...triggers },
      returnToPrimary,
    };
  }

  const dirty = $derived(chainSignature(draftChain()) !== savedSignature);
  const scrolling = $derived(rows.length > FALLBACK_LIST_SCROLL_THRESHOLD);
  const atLimit = $derived(rows.length >= FALLBACK_CHAIN_MAX_STEPS);
  const optionByValue = $derived(new Map(options.map((option) => [option.value, option])));
  const usedValues = $derived(
    new Set([
      ...rows.map((row) => `${row.step.provider}:${row.step.model}`),
      ...(primary?.value ? [primary.value] : []),
    ]),
  );
  const addableOptions = $derived(options.filter((option) => !usedValues.has(option.value)));
  const reorderHint = $derived(
    `${formatShortcut('Alt+ArrowUp')} / ${formatShortcut('Alt+ArrowDown')}`,
  );

  function resetFrom(value: FallbackChain | null | undefined) {
    rows = rowsOf(value);
    const base = value ?? createEmptyFallbackChain();
    triggers = { ...base.triggers };
    returnToPrimary = base.returnToPrimary;
    savedSignature = chainSignature(value);
    error = null;
    errorStepIndex = undefined;
  }

  // A newer saved chain replaces the draft only when the user has nothing
  // unsaved; while a save is in flight the optimistic copy is ignored.
  $effect(() => {
    const incoming = chain;
    const signature = chainSignature(incoming);
    untrack(() => {
      if (saving || signature === savedSignature) return;
      if (!dirty) resetFrom(incoming);
    });
  });

  function statusFor(step: FallbackStep, index: number): FallbackStepDisplayStatus {
    if (errorStepIndex === index) return 'model_unavailable';
    if (!chain) return 'unsaved';
    const key = fallbackStepKey(step);
    const saved = chain.steps.findIndex((candidate) => fallbackStepKey(candidate) === key);
    return saved >= 0 ? (chain.stepStatuses[saved] ?? 'model_unverified') : 'unsaved';
  }

  function stepName(step: FallbackStep): string {
    if (step.label) return step.label;
    return optionByValue.get(`${step.provider}:${step.model}`)?.name ?? step.model;
  }

  function reasoningOptions(step: FallbackStep) {
    const reported = optionByValue.get(`${step.provider}:${step.model}`)?.reasoningLevels;
    if (step.provider === 'freebuff') {
      // This saved-step schema supports only its existing wire values. Label
      // them using the full exact account/model ladder, never a guessed list.
      const config = buildReasoningConfigFromLevels(reported, 'reasoning.effort', 'freebuff');
      const selectable = config?.options.filter((option) =>
        (FALLBACK_REASONING_LEVELS as readonly string[]).includes(option.value),
      ) ?? [];
      const choices = [
        { value: '', label: 'Default' },
        ...selectable.map(({ value, label }) => ({ value, label })),
      ];
      if (step.reasoningLevel && !choices.some((option) => option.value === step.reasoningLevel)) {
        return [
          ...choices,
          { value: step.reasoningLevel, label: `${step.reasoningLevel} (not currently offered)`, disabled: true },
        ];
      }
      return choices;
    }
    const levels = reported?.length
      ? FALLBACK_REASONING_LEVELS.filter((level) => reported.includes(level))
      : [...FALLBACK_REASONING_LEVELS];
    if (step.reasoningLevel && !levels.includes(step.reasoningLevel)) levels.push(step.reasoningLevel);
    return [
      { value: '', label: 'Default' },
      ...levels.map((level) => ({
        value: level,
        label: level === 'xhigh' ? 'Extra high' : level.charAt(0).toUpperCase() + level.slice(1),
      })),
    ];
  }

  function clearStepError() {
    errorStepIndex = undefined;
  }

  function addStep(value: string) {
    const option = optionByValue.get(value);
    if (!option || atLimit) return;
    rows = [...rows, { id: nextRowId++, step: { provider: option.provider, model: option.model } }];
    pickerOpen = false;
    announcement = `Added ${option.name} as fallback ${rows.length}.`;
    void tick().then(() => {
      if (listEl) listEl.scrollTop = listEl.scrollHeight;
    });
  }

  function removeStep(index: number) {
    const removed = rows[index];
    if (!removed) return;
    rows = rows.filter((_, i) => i !== index);
    if (errorStepIndex === index) clearStepError();
    announcement = `Removed ${stepName(removed.step)}.`;
  }

  async function moveStep(from: number, to: number, focus = false) {
    if (from === to || from < 0 || to < 0 || from >= rows.length || to >= rows.length) return;
    const next = rows.slice();
    const [row] = next.splice(from, 1);
    next.splice(to, 0, row);
    rows = next;
    clearStepError();
    announcement = `Moved ${stepName(row.step)} to position ${to + 1} of ${rows.length}.`;
    if (focus) {
      await tick();
      listEl
        ?.querySelector<HTMLElement>(`[data-row-id="${row.id}"] [data-step-handle]`)
        ?.focus();
    }
  }

  function setReasoning(index: number, value: string) {
    const row = rows[index];
    if (!row) return;
    const step: FallbackStep = { provider: row.step.provider, model: row.step.model };
    if (row.step.label) step.label = row.step.label;
    if (value) step.reasoningLevel = value as FallbackReasoningLevel;
    rows = rows.map((candidate, i) => (i === index ? { ...candidate, step } : candidate));
  }

  function onRowKeydown(event: KeyboardEvent, index: number) {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    event.stopPropagation();
    void moveStep(index, event.key === 'ArrowUp' ? index - 1 : index + 1, true);
  }

  function onDragStart(event: DragEvent, index: number) {
    dragFrom = index;
    try {
      event.dataTransfer?.setData('text/plain', String(index));
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
    } catch {
      // Some engines refuse dataTransfer writes; the index is kept in state.
    }
  }

  function onDragOver(event: DragEvent, index: number) {
    if (dragFrom === null) return;
    event.preventDefault();
    dragOver = index;
  }

  function onDrop(event: DragEvent, index: number) {
    event.preventDefault();
    const from = dragFrom;
    dragFrom = null;
    dragOver = null;
    if (from !== null) void moveStep(from, index);
  }

  function onDragEnd() {
    dragFrom = null;
    dragOver = null;
  }

  /** One write at a time; edits made during a write go out in the next one. */
  async function flush() {
    if (saving) return;
    saving = true;
    error = null;
    errorStepIndex = undefined;
    while (chainSignature(draftChain()) !== savedSignature) {
      const draft = draftChain();
      const result = await persist(draft);
      if (!result.ok) {
        // The draft stays on screen; the next edit or Retry sends it again.
        error = result.error;
        errorStepIndex = result.stepIndex;
        break;
      }
      savedSignature = chainSignature(draft);
      savedOnce = true;
    }
    saving = false;
  }

  $effect(() => {
    const signature = chainSignature(draftChain());
    untrack(() => {
      if (signature === savedSignature) {
        if (!saving) {
          error = null;
          errorStepIndex = undefined;
        }
        return;
      }
      // Nothing saved or inherited and no steps: a bare trigger toggle must not
      // create an empty chain that would then override the defaults.
      if (!chain && rows.length === 0) return;
      void flush();
    });
  });

  async function clear() {
    if (!onClear || saving) return;
    saving = true;
    error = null;
    const result = await onClear();
    if (result.ok) resetFrom(chain);
    else error = result.error;
    saving = false;
  }
</script>

<div class="fallback-editor" class:fallback-editor-fill={fill} data-testid="fallback-chain-editor">
  <div class="fallback-editor-header">
    {#if header}{@render header()}{/if}
    {#if hint}<p class="fallback-editor-hint">{hint}</p>{/if}
  </div>

  <div class="fallback-editor-body">
    {#if primary}
      <div class="fallback-primary" data-testid="fallback-primary">
        <span class="fallback-index" aria-hidden="true">●</span>
        {#if primary.provider}<ProviderIcon provider={primary.provider} size={14} class="shrink-0" />{/if}
        <span class="min-w-0 flex-1 truncate text-sm font-medium text-[var(--color-text-primary)]"
          >{primary.label}</span
        >
        <span class="fallback-tag">Primary</span>
      </div>
    {/if}

    {#if rows.length === 0}
      <p class="fallback-empty" data-testid="fallback-empty">
        No fallbacks yet. When the {primary ? 'primary model' : 'model'} fails, the turn stops with its
        error.
      </p>
    {:else}
      <ol
        bind:this={listEl}
        class="fallback-steps"
        class:fallback-steps-scroll={scrolling}
        data-testid="fallback-steps"
        data-scrolling={scrolling ? 'true' : 'false'}
        aria-label="Fallback order"
      >
        {#each rows as row, index (row.id)}
          {@const status = statusFor(row.step, index)}
          <!-- Drag events and the Alt+Arrow reorder chord bubble from the row's
               own controls (the handle is the focusable reorder control). -->
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <li
            class="fallback-step"
            class:is-active={activeStepIndex === index}
            class:is-drop-target={dragOver === index && dragFrom !== index}
            class:is-dragging={dragFrom === index}
            class:is-error={errorStepIndex === index}
            data-row-id={row.id}
            data-testid="fallback-step"
            draggable="true"
            ondragstart={(event) => onDragStart(event, index)}
            ondragover={(event) => onDragOver(event, index)}
            ondrop={(event) => onDrop(event, index)}
            ondragend={onDragEnd}
            onkeydown={(event) => onRowKeydown(event, index)}
          >
            <button
              type="button"
              class="fallback-handle"
              data-step-handle
              aria-label="Reorder {stepName(row.step)}, fallback {index + 1} of {rows.length}"
              title="Drag to reorder, or {reorderHint}"
            >
              <GripVertical size={14} />
            </button>
            <span class="fallback-index">{index + 1}</span>
            <ProviderIcon provider={row.step.provider} size={14} class="shrink-0" />
            <span class="fallback-step-text">
              <span class="block truncate text-sm text-[var(--color-text-primary)]">{stepName(row.step)}</span>
              <span class="block truncate text-[11px] text-[var(--color-text-muted)]"
                >{providerLabel(row.step.provider || 'unknown')}{#if activeStepIndex === index}
                  · <span class="text-[var(--color-accent)]">Running now</span>{/if}</span
              >
            </span>
            <FallbackStepStatusChip {status} />
            <div class="fallback-reasoning">
              <KorySelect
                value={row.step.reasoningLevel ?? ''}
                options={reasoningOptions(row.step)}
                label="Reasoning for fallback {index + 1}"
                compact
                dense
                flat
                onchange={(value) => setReasoning(index, value)}
              />
            </div>
            <div class="fallback-step-actions">
              <button
                type="button"
                class="fallback-icon-button"
                aria-label="Move {stepName(row.step)} up"
                title="Move up ({formatShortcut('Alt+ArrowUp')})"
                disabled={index === 0}
                onclick={() => void moveStep(index, index - 1)}><ArrowUp size={13} /></button
              >
              <button
                type="button"
                class="fallback-icon-button"
                aria-label="Move {stepName(row.step)} down"
                title="Move down ({formatShortcut('Alt+ArrowDown')})"
                disabled={index === rows.length - 1}
                onclick={() => void moveStep(index, index + 1)}><ArrowDown size={13} /></button
              >
              <button
                type="button"
                class="fallback-icon-button fallback-remove"
                aria-label="Remove {stepName(row.step)}"
                title="Remove"
                onclick={() => removeStep(index)}><Trash2 size={13} /></button
              >
            </div>
          </li>
        {/each}
      </ol>
    {/if}

    {#if pickerOpen}
      <div class="fallback-picker" data-testid="fallback-picker">
        <div class="fallback-picker-head">
          <span>Add a fallback</span>
          <button
            type="button"
            class="fallback-icon-button"
            aria-label="Close model list"
            onclick={() => (pickerOpen = false)}><X size={13} /></button
          >
        </div>
        <ModelPickerMenu
          options={addableOptions}
          catalogSize={options.length}
          onSelect={addStep}
          {providerLabel}
          searchLabel="Search fallback models"
          autofocus
          listClass="max-h-56"
        >
          {#snippet noMatch(query)}
            {#if query.trim()}
              No models match “{query}”.
            {:else}
              Every connected model is already in this chain.
            {/if}
          {/snippet}
        </ModelPickerMenu>
      </div>
    {:else}
      <button
        type="button"
        class="fallback-add"
        data-testid="fallback-add"
        disabled={atLimit}
        onclick={() => (pickerOpen = true)}
      >
        <Plus size={14} />
        {atLimit ? `Limit of ${FALLBACK_CHAIN_MAX_STEPS} fallbacks reached` : 'Add fallback'}
      </button>
    {/if}

    <div class="fallback-options">
      <button
        type="button"
        class="fallback-options-toggle"
        aria-expanded={optionsOpen}
        onclick={() => (optionsOpen = !optionsOpen)}
      >
        <ChevronRight size={14} class={optionsOpen ? 'rotate-90' : ''} />
        <span>When to fall back</span>
        {#if !optionsOpen}
          <span class="fallback-options-summary"
            >{REASON_SWITCHES.filter((item) => triggers[item.key]).length} of 4 triggers · {RETURN_OPTIONS.find(
              (option) => option.value === returnToPrimary,
            )?.label}</span
          >
        {/if}
      </button>
      {#if optionsOpen}
        <div class="fallback-triggers" data-testid="fallback-triggers">
          {#each REASON_SWITCHES as item (item.key)}
            <SettingsSwitch
              compact
              flat
              checked={triggers[item.key]}
              label={item.label}
              description={item.description}
              onchange={() => {
                triggers = { ...triggers, [item.key]: !triggers[item.key] };
              }}
            />
          {/each}
        </div>
        <div class="fallback-return">
          <KorySelect
            value={returnToPrimary}
            options={RETURN_OPTIONS}
            label="Return to primary"
            description="When the chat goes back to the primary model after a hop."
            compact
            flat
            onchange={(value) => (returnToPrimary = value as FallbackReturnToPrimary)}
          />
        </div>
      {/if}
    </div>
  </div>

  <div class="fallback-editor-footer">
    {#if error}
      <p class="fallback-error" role="alert" data-testid="fallback-error">
        <CircleAlert size={14} class="shrink-0" />
        <span class="min-w-0 flex-1">{error}</span>
        <button type="button" class="fallback-text-button" disabled={saving} onclick={() => void flush()}
          >Retry</button
        >
      </p>
    {/if}
    <div class="fallback-footer-row">
      {#if onClear && chain}
        <button type="button" class="fallback-text-button" disabled={saving} onclick={() => void clear()}
          >{clearLabel}</button
        >
      {/if}
      <span class="flex-1"></span>
      <span class="fallback-save-state" role="status" data-testid="fallback-save-state"
        >{saving
          ? 'Saving…'
          : !chain && rows.length===0
            ? 'Add a fallback to save these options'
            : dirty && error
            ? 'Not saved'
            : savedOnce
              ? 'Saved'
              : 'Changes save automatically'}</span
      >
    </div>
  </div>
  <span class="sr-only" aria-live="polite">{announcement}</span>
</div>

<style>
  .fallback-editor {
    --fallback-row-height: 3.25rem;
    display: flex;
    min-height: 0;
    flex-direction: column;
    color: var(--color-text-primary);
  }
  .fallback-editor-fill {
    max-height: 100%;
  }
  .fallback-save-state {
    color: var(--color-text-muted);
    font-size: 11px;
  }
  .fallback-editor-fill .fallback-editor-body {
    min-height: 0;
    flex: 1 1 auto;
    overflow-y: auto;
  }
  .fallback-editor-header {
    position: sticky;
    top: 0;
    z-index: 1;
    flex-shrink: 0;
    background: var(--color-surface-2);
  }
  .fallback-editor-hint {
    padding: 0 0.85rem 0.5rem;
    color: var(--color-text-muted);
    font-size: 11px;
    line-height: 1.45;
  }
  .fallback-editor-body {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.5rem 0.65rem;
  }
  .fallback-primary {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.35rem 0.4rem 0.35rem 1.5rem;
  }
  .fallback-tag {
    color: var(--color-text-muted);
    font-size: 11px;
  }
  .fallback-empty {
    padding: 0.35rem 0.25rem;
    color: var(--color-text-muted);
    font-size: 12px;
    line-height: 1.5;
  }
  .fallback-steps {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .fallback-steps-scroll {
    max-height: calc(var(--fallback-row-height) * 6 + 1.25rem);
    overflow-y: auto;
    overscroll-behavior: contain;
    padding-right: 0.15rem;
  }
  .fallback-step {
    display: flex;
    min-height: var(--fallback-row-height);
    align-items: center;
    gap: 0.4rem;
    border-radius: 0.5rem;
    padding: 0.3rem 0.4rem 0.3rem 0.2rem;
    transition:
      background-color 120ms ease-out,
      opacity 120ms ease-out;
  }
  .fallback-step:focus-within {
    background: color-mix(in srgb, var(--color-surface-3) 55%, transparent);
  }
  .fallback-step:hover {
    background: color-mix(in srgb, var(--color-surface-3) 55%, transparent);
  }
  .fallback-step.is-active {
    background: color-mix(in srgb, var(--color-accent) 12%, transparent);
  }
  .fallback-step.is-error {
    box-shadow: inset 2px 0 0 var(--color-error);
  }
  .fallback-step.is-dragging {
    opacity: 0.5;
  }
  .fallback-step.is-drop-target {
    box-shadow: inset 0 2px 0 var(--color-accent);
  }
  .fallback-handle {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    border-radius: 0.35rem;
    padding: 0.2rem 0.1rem;
    color: var(--color-text-muted);
    cursor: grab;
  }
  .fallback-handle:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-accent) 60%, transparent);
  }
  .fallback-index {
    width: 1.1rem;
    flex-shrink: 0;
    color: var(--color-text-muted);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    text-align: center;
  }
  .fallback-step-text {
    min-width: 0;
    flex: 1 1 auto;
  }
  .fallback-reasoning {
    width: 7rem;
    flex-shrink: 0;
  }
  .fallback-step-actions {
    display: flex;
    flex-shrink: 0;
    align-items: center;
  }
  .fallback-icon-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 0.35rem;
    padding: 0.25rem;
    color: var(--color-text-muted);
    transition:
      color 120ms ease-out,
      background-color 120ms ease-out;
  }
  .fallback-icon-button:hover:not(:disabled) {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .fallback-icon-button:disabled {
    opacity: 0.35;
  }
  .fallback-remove:hover:not(:disabled) {
    color: var(--color-error);
  }
  .fallback-add {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    border-radius: 0.5rem;
    padding: 0.45rem 0.4rem 0.45rem 1.6rem;
    color: var(--color-text-secondary);
    font-size: 12.5px;
    font-weight: 500;
  }
  .fallback-add:hover:not(:disabled) {
    background: color-mix(in srgb, var(--color-surface-3) 55%, transparent);
    color: var(--color-accent);
  }
  .fallback-add:disabled {
    opacity: 0.6;
  }
  .fallback-picker {
    overflow: hidden;
    border-radius: 0.5rem;
    background: var(--color-surface-1);
  }
  .fallback-picker-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.35rem 0.5rem 0.15rem 0.75rem;
    color: var(--color-text-secondary);
    font-size: 11.5px;
    font-weight: 600;
  }
  .fallback-options {
    padding-top: 0.25rem;
  }
  .fallback-options-toggle {
    display: flex;
    width: 100%;
    align-items: center;
    gap: 0.35rem;
    padding: 0.3rem 0.15rem;
    color: var(--color-text-secondary);
    font-size: 12px;
    font-weight: 600;
    text-align: left;
  }
  .fallback-options-summary {
    margin-left: auto;
    overflow: hidden;
    color: var(--color-text-muted);
    font-size: 11px;
    font-weight: 400;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fallback-triggers {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.125rem;
    padding: 0 0.25rem;
  }
  /* One consistent label/description and switch column at every pane width.
     A switch must never sit next to the following trigger's label. */
  .fallback-triggers :global(button[role='switch']) {
    align-items: center;
    min-width: 0;
    padding-block: 0.45rem;
    column-gap: 1rem;
  }
  .fallback-triggers :global(button[role='switch'] > span:last-child) {
    margin-top: 0;
  }
  .fallback-return {
    padding: 0.35rem 0.25rem 0.15rem;
  }
  .fallback-editor-footer {
    position: sticky;
    bottom: 0;
    z-index: 1;
    flex-shrink: 0;
    background: var(--color-surface-2);
    padding: 0.35rem 0.9rem 0.7rem;
  }
  .fallback-error {
    display: flex;
    align-items: flex-start;
    gap: 0.4rem;
    margin-bottom: 0.45rem;
    color: var(--color-error);
    font-size: 12px;
    line-height: 1.45;
  }
  .fallback-footer-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .fallback-text-button {
    color: var(--color-text-secondary);
    font-size: 12px;
    font-weight: 500;
  }
  .fallback-text-button:hover:not(:disabled) {
    color: var(--color-text-primary);
    text-decoration: underline;
  }
</style>
