<script lang="ts">
  /**
   * A registry agent's icon. The published SVGs paint with `currentColor`, which
   * an <img> would render black, so the inlined data URI is used as a mask over
   * the theme's text color. Without an icon, the agent's initial stands in.
   */
  let { name, icon, size = 20 }: { name: string; icon?: string; size?: number } = $props();

  // Only the backend's own inlined form reaches the style attribute.
  const safeIcon = $derived(
    icon && /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/.test(icon) ? icon : null,
  );
</script>

{#if safeIcon}
  <span
    class="mask"
    aria-hidden="true"
    data-testid="agent-icon"
    style="width: {size}px; height: {size}px; -webkit-mask-image: url('{safeIcon}'); mask-image: url('{safeIcon}');"
  ></span>
{:else}
  <span class="initial" aria-hidden="true" data-testid="agent-icon-initial">
    {name.trim().charAt(0).toUpperCase()}
  </span>
{/if}

<style>
  .mask {
    display: inline-block;
    background-color: currentColor;
    -webkit-mask-position: center;
    mask-position: center;
    -webkit-mask-repeat: no-repeat;
    mask-repeat: no-repeat;
    -webkit-mask-size: contain;
    mask-size: contain;
  }
  .initial {
    font-size: 14px;
    font-weight: 600;
    color: var(--color-text-secondary);
  }
</style>
