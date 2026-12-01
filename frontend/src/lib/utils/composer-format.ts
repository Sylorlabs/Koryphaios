// Pure formatting helpers for the composer (CommandInput) lane.
// Extracted from CommandInput.svelte so the component keeps interaction
// state and this module owns side-effect-free label/number formatting.

/** `m:ss` countdown text for a Freebuff turn's remaining wall-clock time. */
export function formatFreebuffTurnRemaining(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, '0')}`;
}

/** Freebuck balance text; em dash when the balance is unknown. */
export function formatFreebucks(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

/** Compact context-size text: `250k`, `1M`, `1.5M`. Empty below 1 token. */
export function formatContextSize(tokens: number | undefined): string {
  if (!tokens || tokens <= 0) return '';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}k`;
}

/** Display label for a fusion effort tier; unknown ids title-case. */
export function fusionEffortLabel(effort: string): string {
  const labels: Record<string, string> = {
    none: 'None',
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'XHigh',
    ultra: 'Ultra',
    max: 'Max',
    fast: 'Fast',
    slow: 'Slow',
  };
  return labels[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1);
}
