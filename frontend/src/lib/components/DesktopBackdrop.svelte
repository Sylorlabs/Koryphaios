<script lang="ts">
  import { onMount } from 'svelte';
  import type { DesktopBackground } from '@koryphaios/shared';
  import { apiFetch } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import DesktopBackdropScene from './DesktopBackdropScene.svelte';

  let { background }: { background: DesktopBackground } = $props();
  let paused = $state(true);
  let video = $state<HTMLVideoElement>();
  let clip = $state<string>();
  let historyId = $derived(background.kind === 'video' ? background.historyId : undefined);
  const symbols = ['{ }', '=>', '[ ]', '</>', '01', '∑'];
  const marks = $derived(
    'glyphs' in background ? background.glyphs ??
          (background.kind === 'stars' ? ['✦', '·', '⋆', '✧'] : symbols)
      : background.kind === 'stars' ? ['✦', '·', '⋆', '✧'] : symbols,
  );

  onMount(() => {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const update = () => (paused = document.hidden || !!reduced?.matches);
    update();
    document.addEventListener('visibilitychange', update);
    reduced?.addEventListener('change', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      reduced?.removeEventListener('change', update);
    };
  });

  $effect(() => {
    const id = historyId;
    if (!id) return;
    const controller = new AbortController();
    let url: string | undefined;
    void (async () => {
      try {
        const response = await apiFetch(apiUrl('/api/desktop-ui/video/' + encodeURIComponent(id)), {
          signal: controller.signal,
        });
        if (!response.ok || !response.headers.get('content-type')?.startsWith('video/')) return;
        const bytes = await response.blob();
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(bytes);
        clip = url;
      } catch {
        // Missing/expired gallery entries leave the underlying theme intact.
      }
    })();
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
      clip = undefined;
    };
  });

  $effect(() => {
    if (!video || !clip || background.kind !== 'video') return;
    video.muted = true;
    video.playbackRate = background.speed ?? 1;
    if (paused) video.pause();
    else void video.play().catch(() => {});
  });
</script>

<div
  class="backdrop"
  class:paused
  class:aquarium={background.kind === 'aquarium'}
  aria-hidden="true"
  style:opacity={background.opacity ?? (background.kind === 'aurora' || background.kind === 'orbital' || background.kind === 'tidal' ? 0.32 : 0.22)}
  style:color={(background.kind !== 'video' && background.color) || 'var(--color-accent)'}
>
  {#if background.kind === 'video'}
    {#if clip}
      <video bind:this={video} src={clip} muted loop playsinline preload="metadata"></video>
    {/if}
  {:else if background.kind === 'aurora' || background.kind === 'orbital' || background.kind === 'tidal'}
    <DesktopBackdropScene kind={background.kind} speed={background.speed} />
  {:else}
    {#each Array(('count' in background ? background.count : undefined) ?? 13) as _, i}
      {@const duration = (19 + ((i * 7) % 25)) / (background.speed ?? 1)}
      <span
        class="particle"
        class:swim={background.kind === 'aquarium'}
        class:reverse={i % 3 === 0}
        style:top={((i * 37 + 4) % 96) + '%'}
        style:left={((i * 61 + 9) % 97) + '%'}
        style:font-size={12 + (i % 6) * 3 + 'px'}
        style:opacity={0.55 + (i % 4) * 0.15}
        style:animation-duration={duration + 's'}
        style:animation-delay={-duration * ((i * 0.617 + 0.25) % 1) + 's'}
      >
        <b style:animation-delay={-i * 1.31 + 's'}>
          {#if background.kind === 'aquarium' && !('glyphs' in background && background.glyphs)}
            <svg viewBox="0 0 80 42" width="3em" height="1.6em" fill="currentColor" focusable="false">
              <g class="tail" style:animation-delay={-0.18*i + 's'}>
                <path d="M24 20Q12 8 2 8Q6 17 7 21Q5 29 2 34Q15 31 24 23Z" opacity=".76" />
                <path d="M22 21L6 14L8 21L6 29Z" opacity=".48" />
              </g>
              <path d="M30 14Q38 5 54 4L48 13M26 27Q34 34 46 37L44 28" opacity=".63" />
              <path d="M18 21Q48 -4 76 21Q51 45 18 21Z" />
              <path d="M27 21Q49 28 72 22Q51 39 27 21Z" fill="var(--color-surface-0)" opacity=".45" />
              <path d="M55 14Q49 22 56 28M72 23L68 23" fill="none" stroke="var(--color-surface-0)" stroke-width="1.6" />
              <path d="M50 22Q44 22 39 31Q49 30 50 22Z" opacity=".8" />
              <circle cx="63" cy="18" r="2.1" fill="var(--color-surface-0)" />
            </svg>
          {:else}{marks[i % marks.length]}{/if}
        </b>
      </span>
    {/each}
    {#if background.kind === 'aquarium'}
      {#each Array(16) as _, i}
        <i
          style:left={((i * 41 + 7) % 99) + '%'}
          style:width={4 + (i % 5) * 2 + 'px'}
          style:animation-duration={(9 + (i % 6) * 2) / (background.speed ?? 1) + 's'}
          style:animation-delay={-i * 2.71 + 's'}
        ></i>
      {/each}
    {/if}
  {/if}
</div>

<style>
  .backdrop,
  video {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    object-fit: cover;
    pointer-events: none;
    user-select: none;
  }
  .backdrop {
    container-type: size;
  }
  .particle,
  i {
    position: absolute;
    white-space: pre;
    font-family: var(--font-mono);
    animation: rise linear infinite;
  }
  .aquarium {
    background: radial-gradient(ellipse at 35% 0%, color-mix(in srgb,currentColor 20%,transparent),transparent 55%);
  }
  .tail {
    transform-origin: 22px 21px;
    animation: fin 1s ease-in-out infinite alternate;
  }
  @keyframes fin {
    from { transform: scaleX(.7) skewY(-9deg); }
    to { transform: scaleX(1) skewY(7deg); }
  }
  .swim {
    left: 0 !important;
    animation-name: swim;
  }
  .reverse {
    animation-direction: reverse;
  }
  .swim.reverse b {
    scale: -1 1;
  }
  b {
    display: block;
    animation: bob 5s ease-in-out infinite alternate;
  }
  i {
    top: 0;
    aspect-ratio: 1;
    border: 1px solid currentColor;
    border-radius: 50%;
  }
  .paused * {
    animation-play-state: paused;
  }
  @media (prefers-reduced-motion: reduce) {
    .particle, .tail, b, i { animation-play-state: paused; }
  }
  @keyframes bob {
    from {
      transform: translateY(-7px);
    }
    to {
      transform: translateY(8px);
    }
  }
  @keyframes swim {
    from {
      transform: translateX(-100%);
    }
    to {
      transform: translateX(101cqw);
    }
  }
  @keyframes rise {
    from {
      transform: translateY(103cqh);
    }
    to {
      transform: translateY(-105cqh);
    }
  }
</style>
