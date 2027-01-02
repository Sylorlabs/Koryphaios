<script lang="ts">
  import type { IdentityTarget, SidebarIdentity } from '$lib/stores/sidebar-identity.svelte';
  import type { ProjectIconSpec } from '@koryphaios/shared';
  import FolderOpen from 'lucide-svelte/icons/folder-open';
  import Folder from 'lucide-svelte/icons/folder';
  import ProjectIcon from './ProjectIcon.svelte';
  import { osIconSvg } from '$lib/utils/os-icons';

  let {
    target,
    identity = target.identity,
    icon = identity.icon,
    assetUrl = identity.assetUrl,
    size = 20,
  }: {
    target: IdentityTarget;
    identity?: SidebarIdentity;
    icon?: ProjectIconSpec;
    assetUrl?: string;
    size?: number;
  } = $props();
  const glyphSize = $derived(Math.round(size * 0.84));
  const glyph = $derived(identity.systemIcon ?? target.iconId);
</script>

{#if icon.mode !== 'automatic' || target.projectPath}
  <ProjectIcon {identity} {icon} {assetUrl} {size} />
{:else}
  <span
    aria-hidden="true"
    data-os-icon={glyph}
    class="inline-flex shrink-0 items-center justify-center"
    style:width={size + 'px'}
    style:height={size + 'px'}
  >
    {#if target.kind === 'machine'}
      {@html osIconSvg(glyph)}
    {:else if target.kind === 'workspace'}
      <FolderOpen size={glyphSize} />
    {:else}
      <Folder size={glyphSize} />
    {/if}
  </span>
{/if}
