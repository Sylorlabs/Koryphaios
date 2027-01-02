<script lang="ts">
  import { slide } from 'svelte/transition';
  import type { ReasoningKind } from '@koryphaios/shared';
  import { requestExpandAnchor } from '$lib/utils/expand-anchor';
  import { formatCompactTokens } from '$lib/utils/cache-break-impact';

  interface Props {
    text: string;
    /** Elapsed reasoning observed by the server or measured by the provider. */
    durationMs?: number;
    /** Server timestamp used by feed callers. Display uses the elapsed duration. */
    thinkingStartedAt?: number;
    agentName: string;
    /** Provider said reasoning is over — the number is final. */
    finalized?: boolean;
    /** Tokens used for this reasoning block, shown next to the timer. */
    thinkingTokens?: number;
    /** Start with the reasoning panel open (user setting). */
    defaultExpanded?: boolean;
    /** The source never recorded how long this took (imported / legacy rows).
     *  Render "time unknown" — never a stopwatch, never 0.0s. */
    timeUnknown?: boolean;
    /** With `timeUnknown`: the whole step's duration, tools included. */
    stepMs?: number;
    reasoningKind?: ReasoningKind;
    active?: boolean;
  }

  let {
    text,
    durationMs,
    agentName: _agentName,
    finalized = false,
    defaultExpanded = false,
    thinkingTokens,
    timeUnknown = false,
    stepMs,
    reasoningKind,
    active = false,
  }: Props = $props();

  // Providers often terminate thoughts with several newlines. With pre-wrap,
  // those become empty line boxes even after the thought has finished.
  const reasoningText = $derived((typeof text === 'string' ? text : '').trim());
  // svelte-ignore state_referenced_locally
  let expanded = $state(defaultExpanded);
  let panelEl = $state<HTMLDivElement>();
  const panelId = $props.id();

  // A number describes observed reasoning only. Counting browser time after
  // the latest event charges quiet network and tool time to the model, then
  // forces the number to snap backwards when the actual stop arrives.
  const isLive = $derived(!finalized && (!timeUnknown || active));
  const displayMs = $derived(
    !timeUnknown && durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0
      ? durationMs
      : undefined,
  );
  const effectiveTimeUnknown = $derived(!isLive && displayMs === undefined);

  function formatDuration(ms: number): string {
    if (ms < 1000) return `${Math.floor(ms)}ms`;
    if (ms < 60_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    const remS = s % 60;
    if (m < 60) return `${m}m ${remS}s`;
    const h = Math.floor(m / 60);
    const remM = m % 60;
    if (h < 24) return `${h}h ${remM}m`;
    const d = Math.floor(h / 24);
    const remH = h % 24;
    return `${d}d ${remH}h`;
  }

  function toggle(event: MouseEvent) {
    // Opening the panel grows this row, which would push every message below
    // it down and out of view. Ask the transcript to absorb that growth into
    // its scroll offset so the messages below keep their place.
    requestExpandAnchor(event.currentTarget);
    expanded = !expanded;
  }

  // Mod+T expands or collapses every reasoning panel in the transcript at once.
  $effect(() => {
    const onToggle = () => (expanded = !expanded);
    window.addEventListener('kory:toggle-thinking', onToggle);
    return () => window.removeEventListener('kory:toggle-thinking', onToggle);
  });

  // Auto-follow the reasoning stream when peeking live.
  $effect(() => {
    void text.length;
    if (expanded && isLive && panelEl) {
      panelEl.scrollTop = panelEl.scrollHeight;
    }
  });
</script>

<!-- Collapsed: reasoning fully hidden — just the stopwatch line -->
<button
  type="button"
  class="thinking-row group"
  onclick={toggle}
  aria-expanded={expanded}
  aria-controls={expanded ? panelId : undefined}
  title={expanded ? 'Hide reasoning' : 'Show reasoning'}
>
  {#if isLive}
    <span class="label shimmer">Thinking…</span>
  {:else if reasoningKind === 'summary'}
    <span class="label done">Reasoning summary</span>
  {:else if effectiveTimeUnknown}
    <span class="label done">Thought</span>
  {:else}
    <span class="label done">Thought for</span>
  {/if}
  {#if effectiveTimeUnknown}
    {#if stepMs}
      <span
        class="stopwatch tabular-nums"
        title="Thinking time was not recorded. This is the whole step, including tools."
        >· step {formatDuration(stepMs)}</span
      >
    {:else}
      <span class="stopwatch time-unknown">· time unknown</span>
    {/if}
  {:else if displayMs !== undefined}
    <span class="stopwatch tabular-nums" class:live={isLive}>
      {reasoningKind === 'summary' && !isLive ? '· ' : ''}{formatDuration(displayMs)}
    </span>
  {/if}
  {#if thinkingTokens && thinkingTokens > 0}
    <span class="thinking-tokens tabular-nums">{formatCompactTokens(thinkingTokens)} tokens</span>
  {/if}
  <span class="expand-cue {expanded ? 'rotated' : ''}" aria-hidden="true">▸</span>
</button>

<!-- Expanded: full reasoning (streams live while thinking) -->
{#if expanded}
  <!-- Scrollable reasoning must be reachable with the keyboard. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    id={panelId}
    class="thinking-expanded"
    role="region"
    aria-label="Reasoning"
    tabindex="0"
    bind:this={panelEl}
    transition:slide={{ duration: 180 }}
  >
    <p class="thinking-full-text">{reasoningText || 'Reasoning not provided.'}</p>
    {#if isLive}
      <span class="live-caret" aria-hidden="true"></span>
    {/if}
  </div>
{/if}

<style>
  .thinking-row {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    cursor: pointer;
    border: none;
    background: none;
    min-height: 28px;
    padding: 2px 0;
    text-align: left;
  }

  .thinking-row:focus-visible,
  .thinking-expanded:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: 3px;
  }

  .label {
    font-size: var(--text-sm);
    color: var(--color-text-muted);
  }

  .label.done {
    font-style: normal;
  }

  /* Claude-style soft left-to-right shimmer while reasoning streams */
  .label.shimmer {
    background: linear-gradient(
      90deg,
      var(--color-text-muted) 30%,
      var(--color-text-primary) 50%,
      var(--color-text-muted) 70%
    );
    background-size: 200% 100%;
    -webkit-background-clip: text;
    background-clip: text;
    -webkit-text-fill-color: transparent;
    animation: think-shimmer 1.8s linear infinite;
  }

  @keyframes think-shimmer {
    0% {
      background-position: 180% 0;
    }
    100% {
      background-position: -80% 0;
    }
  }

  .stopwatch {
    font-size: var(--text-sm);
    color: var(--color-text-muted);
    font-variant-numeric: tabular-nums;
  }

  .stopwatch.live {
    color: var(--color-text-secondary);
  }

  .thinking-tokens {
    font-size: var(--text-sm);
    color: var(--color-text-muted);
    font-variant-numeric: tabular-nums;
  }

  .expand-cue {
    display: inline-block;
    font-size: var(--text-sm);
    color: var(--color-text-muted);
    transition: transform var(--duration-normal) var(--ease-in-out);
    flex-shrink: 0;
  }

  .expand-cue.rotated {
    transform: rotate(90deg);
  }

  .thinking-expanded {
    position: relative;
    padding: var(--space-xs) 0 var(--space-xs) var(--space-md);
    border-left: 1px solid var(--color-border);
    margin: var(--space-xs) 0;
    max-width: 100%;
    max-height: 18rem;
    overflow-y: auto;
    overflow-wrap: anywhere;
    scrollbar-width: thin;
  }

  .thinking-full-text {
    font-size: var(--text-sm);
    line-height: var(--leading-relaxed);
    color: var(--color-text-secondary);
    white-space: pre-wrap;
    margin: 0;
    display: inline;
  }

  .live-caret {
    display: inline-block;
    width: 6px;
    height: 12px;
    margin-left: 2px;
    vertical-align: text-bottom;
    background: var(--color-text-muted);
    animation: think-blink 1s steps(2, start) infinite;
  }

  @keyframes think-blink {
    50% {
      opacity: 0;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .label.shimmer {
      animation: none;
      -webkit-text-fill-color: currentColor;
      background: none;
    }
    .live-caret {
      animation: none;
    }
  }
</style>
