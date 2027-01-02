<script lang="ts">
  import Eye from 'lucide-svelte/icons/eye';
  import EyeOff from 'lucide-svelte/icons/eye-off';

  interface Props {
    visible: boolean;
    /** Accessible label for the toggle, e.g. "Show API key". */
    label: string;
    /** Optional tooltip text; omitted when not provided. */
    title?: string | undefined;
    size?: number;
    ontoggle: () => void;
  }

  let { visible, label, title = undefined, size = 15, ontoggle }: Props = $props();
</script>

<button
  type="button"
  class="secret-visibility absolute inset-y-0 right-1 my-auto z-10"
  onclick={ontoggle}
  aria-label={label}
  title={title}
>
  {#if visible}<EyeOff {size} />{:else}<Eye {size} />{/if}
</button>

<style>
  .secret-visibility {
    display: inline-flex;
    height: 1.9rem;
    width: 1.9rem;
    align-items: center;
    justify-content: center;
    border-radius: 0.45rem;
    color: var(--color-text-muted);
  }
  .secret-visibility:hover,
  .secret-visibility:focus-visible {
    color: var(--color-text-primary);
    background: var(--color-surface-3);
    outline: none;
  }
</style>
