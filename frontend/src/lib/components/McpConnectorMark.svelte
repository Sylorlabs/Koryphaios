<script lang="ts">
  import { knownMcpBrandMark } from '$lib/utils/mcp-registry-icon';
  let { registryId, size = 18 }: { registryId?: string; size?: number } = $props();
  const mark = $derived(knownMcpBrandMark(registryId));
</script>
{#if mark?.monochrome}
  <span class="mark mono" aria-hidden="true" style:width={size + 'px'} style:height={size + 'px'} style:mask-image={'url("' + mark.src + '")'}></span>
{:else if mark}
  <img class="mark" src={mark.src} alt="" width={size} height={size} draggable="false" />
{/if}
<style>
  .mark { display: inline-block; flex-shrink: 0; object-fit: contain; }
  .mono { mask-repeat: no-repeat; mask-size: contain; mask-position: center; background-color: var(--color-text-primary); }
</style>
