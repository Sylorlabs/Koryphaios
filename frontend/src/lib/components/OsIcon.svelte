<script lang="ts">
  import type { ComputeOsFamily } from '@koryphaios/shared';
  import { osIconLabel, osIconSvg } from '$lib/utils/os-icons';

  interface Props {
    iconId?: string | null;
    osFamily?: ComputeOsFamily | null;
    size?: 14 | 16 | 18 | 20 | 24 | 32;
    /** Accessible name. When omitted the icon is decorative. */
    label?: string;
    class?: string;
  }

  let { iconId, osFamily, size = 16, label, class: className = '' }: Props = $props();

  const svgMarkup = $derived(osIconSvg(iconId, osFamily));
  const accessibleLabel = $derived(label ?? osIconLabel(iconId, osFamily));
</script>

<span
  class="inline-flex shrink-0 items-center justify-center overflow-hidden {className}"
  style="width: {size}px; height: {size}px;"
  title={label ? accessibleLabel : undefined}
  role={label ? 'img' : undefined}
  aria-label={label ? accessibleLabel : undefined}
  aria-hidden={label ? undefined : 'true'}
>
  {@html svgMarkup}
</span>
