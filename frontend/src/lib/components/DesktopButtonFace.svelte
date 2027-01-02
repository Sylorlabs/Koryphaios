<script lang="ts">
  import type { DesktopButton } from '@koryphaios/shared';
  import { readableForeground } from '$lib/theme-contrast';

  let { button }: { button: DesktopButton } = $props();
</script>

<span
  class="action-face"
  class:solid={button.variant === 'solid'}
  class:outline-face={button.variant === 'outline'}
  class:tinted={button.variant === 'subtle' || (button.color && !button.variant)}
  style:--button-color={button.color ?? 'var(--color-accent)'}
  style:--button-ink={button.color ? readableForeground(button.color) : 'var(--color-on-accent)'}
  style:border-radius={button.radius == null ? undefined : button.radius + 'px'}
>
  {#if button.glyph}<span aria-hidden="true">{button.glyph}</span>{/if}
  {button.label}
</span>

<style>
  .action-face {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.375rem;
    white-space: nowrap;
    color: var(--color-text-primary);
    background: var(--color-surface-2);
    font-size: 0.75rem;
    line-height: 1rem;
    padding: 0.375rem 0.625rem;
    border: 1px solid var(--color-border);
    border-radius: 0.5rem;
  }
  .tinted {
    background: color-mix(in srgb, var(--button-color) 14%, var(--color-surface-1));
    border-color: color-mix(in srgb, var(--button-color) 40%, var(--color-border));
  }
  .outline-face {
    background: transparent;
    border-color: var(--button-color);
  }
  .solid {
    color: var(--button-ink);
    background: var(--button-color);
    border-color: var(--button-color);
    font-weight: 600;
  }
  :global(button:enabled:hover) .action-face {
    border-color: var(--button-color);
    box-shadow: inset 0 0 0 1px currentColor;
  }
</style>
