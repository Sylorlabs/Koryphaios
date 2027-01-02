<script lang="ts">
  import { onMount, type Snippet } from 'svelte';

  let {
    open = false,
    expanded = false,
    agent = false,
    wide = false,
    compact = $bindable(false),
    suspended = false,
    chat,
    panel,
    controls,
    label = 'Workspace',
  }: {
    open?: boolean;
    expanded?: boolean;
    agent?: boolean;
    wide?: boolean;
    compact?: boolean;
    suspended?: boolean;
    chat: Snippet;
    panel?: Snippet;
    controls: Snippet;
    label?: string;
  } = $props();
  let root: HTMLDivElement;
  let width = $state(0);
  let customFraction = $state<number | null>(null);
  let dragging = $state(false);
  const minimum = 380;
  const defaultFraction = $derived(
    wide && width > 0
      ? Math.max(0.58, Math.min(0.68, 720 / width))
      : wide
        ? 0.6
        : 0.48,
  );
  const fraction = $derived(customFraction ?? defaultFraction);
  const full = $derived(open && (expanded || compact));
  const split = $derived(open && !full);
  const size = $derived(Math.max(minimum, Math.min(width - minimum, Math.round(width * fraction))));
  $effect(() => {
    compact = width > 0 && width < minimum * 2;
  });

  onMount(() => {
    const measure = () => {
      width = root.clientWidth;
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  });

  function resize(next: number) {
    if (width >= minimum * 2)
      customFraction = Math.max(minimum, Math.min(width - minimum, next)) / width;
  }
  function onKey(event: KeyboardEvent) {
    if (!['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    resize(
      event.key === 'Home'
        ? minimum
        : event.key === 'End'
          ? width - minimum
          : size + (event.key === 'ArrowLeft' ? 24 : -24),
    );
  }
</script>

<div
  class="workspace-split"
  class:split
  class:full
  class:agent={open && agent}
  class:dragging
  bind:this={root}
  hidden={suspended}
  style:--right-width={size + 'px'}
>
  <div class="main-view" inert={full}>
    {#if !suspended}{@render chat()}{/if}
  </div>
  {#if split}
    <!-- A focusable separator is the ARIA splitter pattern. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="divider"
      role="separator"
      aria-label="Resize workspace panel"
      aria-orientation="vertical"
      aria-valuemin={minimum}
      aria-valuemax={width - minimum}
      aria-valuenow={size}
      tabindex="0"
      onkeydown={onKey}
      ondblclick={() => (customFraction = null)}
      onpointerdown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        dragging = true;
      }}
      onpointermove={(e) => {
        if (dragging) resize(root.getBoundingClientRect().right - e.clientX);
      }}
      onlostpointercapture={() => (dragging = false)}
    ></div>
  {/if}
  <aside class="side-view" aria-label={label} hidden={!open} inert={!open}>
    {@render panel?.()}
  </aside>
  <div class="chat-controls" inert={full}>
    {#if !suspended}{@render controls()}{/if}
  </div>
</div>

<style>
  .workspace-split {
    display: grid;
    flex: 1;
    min-height: 0;
    min-width: 0;
    grid-template-columns: minmax(0, 1fr) 0;
    grid-template-rows: minmax(0, 1fr) auto;
  }
  .workspace-split[hidden] {
    display: none;
  }
  .workspace-split.split {
    grid-template-columns: minmax(0, 1fr) var(--right-width);
  }
  .workspace-split.full {
    grid-template-columns: 0 minmax(0, 1fr);
  }
  .main-view,
  .side-view,
  .chat-controls {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .main-view {
    grid-area: 1 / 1;
  }
  .side-view {
    grid-area: 1 / 2 / 3;
    overflow: hidden;
    background: var(--color-surface-1);
  }
  .chat-controls {
    grid-area: 2 / 1;
  }
  .full .main-view,
  .full .chat-controls,
  .side-view[hidden] {
    display: none;
  }
  .divider {
    grid-area: 1 / 2 / 3;
    z-index: 4;
    width: 9px;
    margin-left: -4px;
    cursor: col-resize;
    touch-action: none;
    display: flex;
    justify-content: center;
    outline: none;
  }
  .divider::after {
    content: '';
    width: 1px;
    background: var(--color-border);
  }
  .divider:is(:focus-visible, :hover)::after,
  .dragging .divider::after {
    width: 2px;
    background: var(--color-accent);
  }
  .dragging {
    user-select: none;
    cursor: col-resize;
  }
</style>
