<script lang="ts">
  /**
   * Test fixture: a ScopedErrorBoundary lane next to a sibling that must
   * survive the lane's failure. Mirrors the real lanes in
   * `components/shell/AppShell.svelte` (Sidebar / Workspace / Composer).
   */
  import ScopedErrorBoundary from '../ScopedErrorBoundary.svelte';
  import ThrowingEffect from './ThrowingEffect.svelte';

  interface Props {
    shouldThrow?: boolean;
    message?: string;
    label?: string;
  }

  let { shouldThrow = true, message = 'lane exploded', label = 'Workspace' }: Props = $props();
</script>

<p data-testid="outside-lane">outside the lane</p>
<ScopedErrorBoundary {label}>
  {#if shouldThrow}
    <ThrowingEffect {message} />
  {:else}
    <p data-testid="lane-content">lane content</p>
  {/if}
</ScopedErrorBoundary>
