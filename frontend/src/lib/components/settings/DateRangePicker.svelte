<script lang="ts">
  /**
   * Calendar date-range picker for usage and billing.
   *
   * One control that does everything: a preset rail (trailing windows,
   * calendar-aligned windows, and "N days from a chosen start"), a month grid
   * that can navigate to any month/day/year, and an exact range readout.
   *
   * Selecting a preset applies it immediately, selecting days in the grid
   * builds a range that is applied on confirm.
   */
  import { tick } from 'svelte';
  import CalendarDays from 'lucide-svelte/icons/calendar-days';
  import ChevronLeft from 'lucide-svelte/icons/chevron-left';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import type { UsageDateRange } from '$lib/utils/usage-analytics';
  import {
    DATE_RANGE_PRESETS,
    FORWARD_SPANS,
    addDays,
    endOfDayExclusive,
    formatRangeLabel,
    formatShortDay,
    monthGrid,
    normalizeRange,
    rangeContains,
    rangeDayCount,
    resolvePreset,
    startOfDay,
    type MonthCell,
  } from '$lib/utils/date-range';

  interface Props {
    /** Applied range, or null while nothing is chosen. */
    value?: UsageDateRange | null;
    /** Human label for the current selection, e.g. `Last 30 days`. */
    label?: string;
    onApply: (range: UsageDateRange, label: string) => void;
    onClear?: () => void;
    disabled?: boolean;
  }

  let { value = null, label = '', onApply, onClear, disabled = false }: Props = $props();

  const DOW = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

  let open = $state(false);
  let root = $state<HTMLDivElement>();
  let popover = $state<HTMLDivElement>();
  // Horizontal correction when the right-anchored popover would cross a viewport edge.
  let popoverShift = $state(0);
  const today = startOfDay(Date.now());
  let viewYear = $state(new Date().getFullYear());
  let viewMonth = $state(new Date().getMonth());
  // Anchor for "N days from start"; defaults to the applied start or today.
  // Opening the picker copies the current selection into this draft.
  let anchor = $state<number | null>(null);
  // First click of a two-click range selection.
  let pendingStart = $state<number | null>(null);
  let hoverTs = $state<number | null>(null);

  const cells = $derived(monthGrid(viewYear, viewMonth));
  const draft = $derived<UsageDateRange | null>(
    pendingStart == null
      ? null
      : hoverTs != null
        ? normalizeRange(pendingStart, hoverTs)
        : { startTs: startOfDay(pendingStart), endTs: endOfDayExclusive(pendingStart) },
  );
  const shown = $derived(draft ?? value);
  const monthName = $derived(
    new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(
      new Date(viewYear, viewMonth, 1),
    ),
  );

  async function toggle() {
    if (disabled) return;
    open = !open;
    if (open) {
      anchor = value ? value.startTs : null;
      pendingStart = null;
      hoverTs = null;
      popoverShift = 0;
      await tick();
      clampPopover();
    }
  }

  /**
   * Keeps the popover on screen. The popover is anchored to the trigger's right
   * edge so it opens leftward, and the measured offset nudges it only when the
   * trigger sits near a viewport edge.
   */
  function clampPopover() {
    if (!popover) return;
    const margin = 8;
    const rect = popover.getBoundingClientRect();
    // Rect includes the current shift, so subtract it to measure the anchor.
    const baseLeft = rect.left - popoverShift;
    const baseRight = rect.right - popoverShift;
    let shift = 0;
    if (baseLeft < margin) shift = margin - baseLeft;
    else if (baseRight > window.innerWidth - margin) {
      shift = window.innerWidth - margin - baseRight;
    }
    popoverShift = shift;
  }

  function shiftMonth(delta: number) {
    const next = new Date(viewYear, viewMonth + delta, 1);
    viewYear = next.getFullYear();
    viewMonth = next.getMonth();
  }

  function shiftYear(delta: number) {
    viewYear += delta;
  }

  function jumpTo(value: number) {
    const date = new Date(value);
    viewYear = date.getFullYear();
    viewMonth = date.getMonth();
  }

  function goToday() {
    jumpTo(today);
  }

  function pickDay(cell: MonthCell, event: MouseEvent) {
    if (!cell.inMonth) jumpTo(cell.ts);
    if (event.shiftKey && anchor != null) {
      // Shift-click extends from the anchor, which is the "from a date" gesture.
      const range = normalizeRange(anchor, cell.ts);
      onApply(range, `${rangeDayCount(range)} days from ${formatShortDay(range.startTs)}`);
      open = false;
      return;
    }
    if (pendingStart == null) {
      pendingStart = cell.ts;
      anchor = cell.ts;
      return;
    }
    const range = normalizeRange(pendingStart, cell.ts);
    pendingStart = null;
    onApply(range, formatRangeLabel(range));
    open = false;
  }

  function applyPreset(preset: (typeof DATE_RANGE_PRESETS)[number]) {
    const range = resolvePreset(preset, Date.now(), anchor ?? undefined);
    onApply(range, preset.label);
    open = false;
  }

  function applyForwardSpan(span: (typeof FORWARD_SPANS)[number]) {
    const start = anchor ?? value?.startTs ?? today;
    const range = { startTs: startOfDay(start), endTs: addDays(startOfDay(start), span.days) };
    onApply(range, `${span.days} days from ${formatShortDay(range.startTs)}`);
    open = false;
  }

  function clear() {
    onClear?.();
    open = false;
  }

  $effect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (root && !root.contains(event.target as Node)) open = false;
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') open = false;
    };
    const onResize = () => clampPopover();
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  });
</script>

<div class="date-range" bind:this={root}>
  <button
    type="button"
    class="trigger"
    class:open
    {disabled}
    aria-haspopup="dialog"
    aria-expanded={open}
    onclick={toggle}
  >
    <CalendarDays size={13} strokeWidth={1.9} />
    <span class="trigger-label">{label || 'All time'}</span>
    <span class="caret">▾</span>
  </button>

  {#if open}
    <div
      class="popover"
      role="dialog"
      aria-label="Choose a date range"
      bind:this={popover}
      style:transform={popoverShift ? `translateX(${popoverShift}px)` : undefined}
    >
      <div class="body">
        <div class="rail">
          <div class="rail-title">Presets</div>
          {#each DATE_RANGE_PRESETS as preset (preset.id)}
            <button type="button" class="rail-item" onclick={() => applyPreset(preset)}>
              <span>{preset.label}</span>
              {#if preset.hint}<span class="hint">{preset.hint}</span>{/if}
            </button>
          {/each}
          <div class="rail-title">From a date</div>
          {#if anchor == null}
            <div class="rail-empty">pick a start...</div>
          {:else}
            {#each FORWARD_SPANS as span (span.id)}
              <button type="button" class="rail-item" onclick={() => applyForwardSpan(span)}>
                <span>{span.label}</span>
              </button>
            {/each}
          {/if}
        </div>

        <div class="calendar">
          <div class="cal-head">
            <div class="nav-group">
              <button type="button" class="nav" title="Previous year" onclick={() => shiftYear(-1)}>
                &#171;
              </button>
              <button type="button" class="nav" title="Previous month" onclick={() => shiftMonth(-1)}>
                <ChevronLeft size={12} strokeWidth={2.2} />
              </button>
            </div>
            <button type="button" class="month-label" onclick={goToday} title="Jump to today">
              {monthName}
            </button>
            <div class="nav-group">
              <button type="button" class="nav" title="Next month" onclick={() => shiftMonth(1)}>
                <ChevronRight size={12} strokeWidth={2.2} />
              </button>
              <button type="button" class="nav" title="Next year" onclick={() => shiftYear(1)}>
                &#187;
              </button>
            </div>
          </div>

          <div class="dow">
            {#each DOW as day}
              <span>{day}</span>
            {/each}
          </div>

          <div class="grid">
            {#each cells as cell (cell.ts)}
              {@const selected = shown ? rangeContains(shown, cell.ts) : false}
              {@const isEdge =
                shown != null &&
                (startOfDay(cell.ts) === startOfDay(shown.startTs) ||
                  startOfDay(cell.ts) === startOfDay(shown.endTs - 1))}
              <button
                type="button"
                class="day"
                class:dim={!cell.inMonth}
                class:in-range={selected}
                class:edge={isEdge}
                class:today={cell.ts === today}
                onclick={(event) => pickDay(cell, event)}
                onmouseenter={() => (hoverTs = cell.ts)}
                onmouseleave={() => (hoverTs = null)}
              >
                {cell.day}
              </button>
            {/each}
          </div>

          <div class="footer">
            <div class="bounds">
              <span class="bound">
                <span class="bound-k">From</span>
                <span class="bound-v">{shown ? formatShortDay(shown.startTs) : '--'}</span>
              </span>
              <span class="arrow">&rarr;</span>
              <span class="bound">
                <span class="bound-k">To</span>
                <span class="bound-v">
                  {shown ? formatShortDay(shown.endTs - 1) : '--'}
                </span>
              </span>
              {#if shown && shown.startTs > 0}
                <span class="days">{rangeDayCount(shown)}d</span>
              {/if}
            </div>
            <div class="actions">
              {#if onClear}
                <button type="button" class="btn ghost" onclick={clear}>Reset</button>
              {/if}
              <button type="button" class="btn ghost" onclick={() => (open = false)}>Close</button>
            </div>
          </div>
          <div class="tz">
            {#if pendingStart != null}
              Click an end day, or shift-click to extend from the start
            {:else}
              Click a day to start, shift-click to extend, click the month to jump to today
            {/if}
          </div>
        </div>
      </div>
    </div>
  {/if}
</div>

<style>
  .date-range {
    position: relative;
    display: inline-block;
  }
  .trigger {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 8px;
    border-radius: 7px;
    border: 1px solid color-mix(in srgb, var(--color-accent) 35%, transparent);
    background: color-mix(in srgb, var(--color-accent) 10%, transparent);
    color: var(--color-text);
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition: border-color 140ms ease-out, background 140ms ease-out;
  }
  .trigger:hover:not(:disabled),
  .trigger.open {
    border-color: color-mix(in srgb, var(--color-accent) 65%, transparent);
    background: color-mix(in srgb, var(--color-accent) 16%, transparent);
  }
  .trigger:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .trigger-label {
    max-width: 15rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .caret {
    font-size: 8px;
    opacity: 0.6;
  }

  .popover {
    position: absolute;
    z-index: 60;
    top: calc(100% + 6px);
    /* Anchor to the trigger's right edge so the wide popover opens leftward
       and cannot run off the right side of the window. */
    right: 0;
    left: auto;
    border: 1px solid color-mix(in srgb, var(--color-accent) 22%, var(--color-border));
    border-radius: 12px;
    background: var(--color-surface-2);
    box-shadow: 0 18px 40px rgba(0, 0, 0, 0.55);
    overflow: hidden;
  }

  .body {
    display: flex;
    align-items: stretch;
  }

  .rail {
    width: 124px;
    flex: 0 0 auto;
    padding: 8px 6px;
    display: flex;
    flex-direction: column;
    gap: 1px;
    border-right: 1px solid color-mix(in srgb, var(--color-accent) 14%, transparent);
    max-height: 19rem;
    overflow-y: auto;
  }
  .rail-title {
    font-size: 9px;
    text-transform: uppercase;
    letter-spacing: 0.09em;
    color: var(--color-text-muted);
    padding: 6px 7px 3px;
  }
  .rail-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    width: 100%;
    padding: 5px 7px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--color-text);
    font-size: 10.5px;
    text-align: left;
    cursor: pointer;
  }
  .rail-item:hover {
    background: color-mix(in srgb, var(--color-accent) 16%, transparent);
    font-weight: 600;
  }
  .rail-item .hint {
    font-size: 9px;
    color: var(--color-text-muted);
  }
  .rail-empty {
    font-size: 10px;
    font-style: italic;
    color: var(--color-text-muted);
    padding: 4px 7px;
  }

  .calendar {
    padding: 9px 10px 10px;
    min-width: 0;
  }
  .cal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 6px;
    gap: 4px;
  }
  .month-label {
    border: 0;
    background: transparent;
    color: var(--color-text);
    font-size: 11px;
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
  }
  .nav-group {
    display: flex;
    gap: 3px;
  }
  .nav {
    width: 18px;
    height: 18px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--color-border);
    border-radius: 5px;
    background: transparent;
    color: var(--color-text-muted);
    font-size: 9px;
    cursor: pointer;
  }
  .nav:hover {
    border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-border));
    color: var(--color-text);
  }

  .dow,
  .grid {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
  }
  .dow span {
    font-size: 8.5px;
    text-align: center;
    color: var(--color-text-muted);
    padding: 2px 0 4px;
  }
  .day {
    border: 0;
    background: transparent;
    font: inherit;
    font-size: 10px;
    font-variant-numeric: tabular-nums;
    padding: 5px 0;
    color: var(--color-text);
    cursor: pointer;
    border-radius: 5px;
  }
  .day.dim {
    color: color-mix(in srgb, var(--color-text-muted) 55%, transparent);
  }
  .day.in-range {
    background: color-mix(in srgb, var(--color-accent) 14%, transparent);
    border-radius: 0;
  }
  .day.edge {
    background: var(--color-accent);
    color: var(--color-accent-contrast, #1a1408);
    font-weight: 700;
    border-radius: 5px;
  }
  .day.today {
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-accent) 55%, transparent);
    border-radius: 5px;
  }
  .day:hover {
    background: color-mix(in srgb, var(--color-accent) 26%, transparent);
    border-radius: 5px;
  }

  .footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-top: 8px;
    padding-top: 7px;
    border-top: 1px solid color-mix(in srgb, var(--color-accent) 14%, transparent);
    font-size: 9.5px;
  }
  .bounds {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }
  .bound {
    display: inline-flex;
    gap: 4px;
    align-items: center;
    border: 1px solid var(--color-border);
    border-radius: 6px;
    padding: 2px 6px;
    font-variant-numeric: tabular-nums;
  }
  .bound-k {
    color: var(--color-text-muted);
    font-size: 8.5px;
  }
  .bound-v {
    font-weight: 600;
  }
  .arrow {
    opacity: 0.5;
  }
  .days {
    color: var(--color-text-muted);
    font-size: 9px;
  }
  .actions {
    display: inline-flex;
    gap: 4px;
  }
  .btn {
    border-radius: 6px;
    padding: 4px 9px;
    font-size: 9.5px;
    font-weight: 600;
    cursor: pointer;
    border: 1px solid transparent;
  }
  .btn.ghost {
    background: transparent;
    border-color: color-mix(in srgb, var(--color-accent) 25%, var(--color-border));
    color: var(--color-text);
  }
  .btn.ghost:hover {
    border-color: color-mix(in srgb, var(--color-accent) 55%, var(--color-border));
  }
  .tz {
    margin-top: 6px;
    font-size: 8.5px;
    color: var(--color-text-muted);
    text-align: center;
  }

  @media (max-width: 760px) {
    .popover {
      position: fixed;
      inset: auto 8px 8px 8px;
    }
    .body {
      flex-direction: column;
    }
    .rail {
      width: auto;
      border-right: 0;
      border-bottom: 1px solid color-mix(in srgb, var(--color-accent) 14%, transparent);
      flex-direction: row;
      flex-wrap: wrap;
      align-items: center;
      max-height: none;
    }
    .rail-title {
      width: 100%;
    }
  }
</style>
