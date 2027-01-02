<script lang="ts">
  import { onMount } from 'svelte';
  import Minus from 'lucide-svelte/icons/minus';
  import Plus from 'lucide-svelte/icons/plus';
  import RotateCcw from 'lucide-svelte/icons/rotate-ccw';
  import Check from 'lucide-svelte/icons/check';
  import { theme } from '$lib/stores/theme.svelte';
  import {
    formatZoomPercent,
    parseZoomPercent,
    zoomIntentFromKeyEvent,
    ZOOM_DEFAULT,
    ZOOM_MAX,
    ZOOM_MIN,
  } from '$lib/utils/app-zoom';
  import { formatShortcut } from '$lib/utils/platform';

  let open = $state(false);
  let panel: HTMLFormElement | undefined = $state();
  let draft = $state<string | null>(null);
  let invalid = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  function close() {
    clearTimeout(timer);
    open = false;
    draft = null;
    invalid = false;
  }

  function scheduleClose() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!panel?.matches(':hover, :focus-within')) close();
    }, 4_000);
  }

  function adjust(intent: 'in' | 'out' | 'reset') {
    if (intent === 'in') theme.zoomIn();
    else if (intent === 'out') theme.zoomOut();
    else theme.resetZoom();
    open = true;
    draft = null;
    invalid = false;
    scheduleClose();
  }

  function apply(event: SubmitEvent) {
    event.preventDefault();
    if (draft === null) return;
    const zoom = parseZoomPercent(draft);
    if (zoom === undefined) {
      invalid = true;
      return;
    }
    theme.setZoom(zoom);
    draft = null;
    invalid = false;
    scheduleClose();
  }

  onMount(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && open) {
        if (panel?.contains(document.activeElement)) {
          event.preventDefault();
          event.stopPropagation();
        }
        close();
        return;
      }
      const intent = zoomIntentFromKeyEvent(event);
      if (!intent) return;
      event.preventDefault();
      adjust(intent);
    }

    function handleOutsidePress(event: PointerEvent) {
      if (open && event.target instanceof Node && !panel?.contains(event.target)) close();
    }

    window.addEventListener('keydown', handleKey, true);
    window.addEventListener('pointerdown', handleOutsidePress, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', handleKey, true);
      window.removeEventListener('pointerdown', handleOutsidePress, true);
    };
  });
</script>

{#if open}
  <div class="interface-zoom-anchor">
    <form
      bind:this={panel}
      class="interface-zoom"
      aria-label="Interface zoom"
      onsubmit={apply}
      onfocusout={scheduleClose}
      onpointerleave={scheduleClose}
    >
      <button
        type="button"
        aria-label="Zoom out"
        title="Zoom out ({formatShortcut('Mod+-')})"
        disabled={theme.zoom <= ZOOM_MIN}
        onclick={() => adjust('out')}><Minus size={18} /></button
      >
      <input
        type="text"
        inputmode="decimal"
        aria-label="Zoom percentage"
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? 'interface-zoom-error' : undefined}
        value={draft ?? formatZoomPercent(theme.zoom)}
        onfocus={(event) => event.currentTarget.select()}
        oninput={(event) => {
          draft = event.currentTarget.value;
          invalid = false;
        }}
      />
      <button
        type="button"
        aria-label="Zoom in"
        title="Zoom in ({formatShortcut('Mod++')})"
        disabled={theme.zoom >= ZOOM_MAX}
        onclick={() => adjust('in')}><Plus size={18} /></button
      >
      {#if draft !== null}
        <button type="submit" aria-label="Apply zoom percentage" title="Apply zoom percentage">
          <Check size={18} />
        </button>
      {/if}
      <button
        type="button"
        aria-label="Reset zoom to 100%"
        title="Reset zoom ({formatShortcut('Mod+0')})"
        disabled={theme.zoom === ZOOM_DEFAULT && draft === null}
        onclick={() => adjust('reset')}><RotateCcw size={16} /></button
      >
      {#if invalid}
        <span id="interface-zoom-error" class="error" role="alert"
          >Enter a positive percentage.</span
        >
      {/if}
    </form>
  </div>
{/if}

<style>
  .interface-zoom-anchor {
    position: fixed;
    z-index: var(--z-tooltip);
    inset-block-start: calc(var(--header-height) + var(--space-2));
    inset-inline: 0;
    display: flex;
    justify-content: center;
    pointer-events: none;
  }

  .interface-zoom {
    position: relative;
    /* The control must stay usable while the surrounding app changes scale. */
    zoom: calc(1 / var(--app-render-zoom, 1));
    pointer-events: auto;
    display: flex;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-1);
    border: 1px solid var(--color-border-bright);
    border-radius: var(--radius-xl);
    background: var(--color-surface-1);
    color: var(--color-text-primary);
    box-shadow: 0 8px 24px rgb(0 0 0 / 24%);
  }

  button,
  input {
    height: var(--size-button-height-lg);
    border-radius: var(--radius-md);
  }

  button {
    display: grid;
    width: var(--size-button-height-lg);
    place-items: center;
    color: var(--color-text-secondary);
    cursor: pointer;
  }

  button:hover:enabled {
    color: var(--color-text-primary);
    background: var(--color-surface-3);
  }

  button:disabled {
    opacity: 0.4;
    cursor: default;
  }

  input {
    width: var(--size-20);
    border: 1px solid var(--color-border);
    background: var(--color-surface-0);
    text-align: center;
    font-variant-numeric: tabular-nums;
  }

  input:focus {
    border-color: var(--color-accent);
  }

  input[aria-invalid='true'] {
    border-color: var(--color-error);
  }

  .error {
    position: absolute;
    inset: calc(100% + var(--space-1)) 0 auto;
    padding: var(--space-2);
    border-radius: var(--radius-md);
    background: var(--color-surface-1);
    color: var(--color-error);
    font-size: var(--text-xs);
    text-align: center;
  }
</style>
