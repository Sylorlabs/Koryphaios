<script lang="ts">
  // Fixed geometry, no external textures, timers, JS animation or filter passes.
  // The browser composites at most two slow transform layers per scene.
  let { kind, speed = 1 }: { kind: 'aurora' | 'orbital' | 'tidal'; speed?: number } = $props();
  const id = $props.id();
  const contours = Array.from({ length: 12 }, (_, i) => {
    const y = 380 + i * 29;
    return `M -100 ${y} C 160 ${y - 210 - i * 4}, 325 ${y - 154}, 515 ${y - 36}
      S 820 ${y + 88 - i * 4}, 1025 ${y - 105} S 1260 ${y - 250}, 1350 ${y - 195}`;
  });
</script>

<svg
  class="scene"
  class:aurora={kind === 'aurora'}
  class:orbital={kind === 'orbital'}
  class:tidal={kind === 'tidal'}
  data-scene={kind}
  viewBox="0 0 1200 720"
  preserveAspectRatio={kind === 'orbital' ? 'xMaxYMid slice' : 'xMidYMid slice'}
  aria-hidden="true"
  focusable="false"
  style:--scene-period={`${(kind === 'orbital' ? 72 : 34) / speed}s`}
>
  {#if kind === 'aurora'}
    <defs>
      <linearGradient id={id + '-silk'} x1="0%" y1="0%" x2="86%" y2="100%">
        <stop offset="0" stop-color="#34d9a6" stop-opacity="0" />
        <stop offset=".28" stop-color="#3ad6c4" stop-opacity=".76" />
        <stop offset=".58" stop-color="currentColor" stop-opacity=".78" />
        <stop offset=".84" stop-color="#9986ee" stop-opacity=".32" />
        <stop offset="1" stop-color="#9986ee" stop-opacity="0" />
      </linearGradient>
      <linearGradient id={id + '-fold'} x1="13%" y1="5%" x2="80%" y2="93%">
        <stop offset="0" stop-color="#79ebca" stop-opacity="0" />
        <stop offset=".33" stop-color="#79ebca" stop-opacity=".66" />
        <stop offset=".57" stop-color="#65abed" stop-opacity=".66" />
        <stop offset="1" stop-color="#b19af4" stop-opacity="0" />
      </linearGradient>
      <radialGradient id={id + '-glow'}>
        <stop offset="0" stop-color="#45dfad" stop-opacity=".25" />
        <stop offset="1" stop-color="#45dfad" stop-opacity="0" />
      </radialGradient>
    </defs>
    <ellipse cx="275" cy="124" rx="530" ry="245" fill={`url(#${id}-glow)`} />
    <g class="aurora-ribbon">
      <path
        d="M-190 267 C45 38 213 -42 440 142 S774 337 987 91 S1207 -46 1420 90
           L1420 250 C1205 85 1098 220 987 302 S728 473 454 287 S85 182 -190 499Z"
        fill={`url(#${id}-silk)`}
      />
      <path
        d="M-140 331 C110 180 218 56 424 202 S700 404 945 245 S1140 29 1320 208
           L1320 274 C1133 134 1064 294 961 336 S728 477 423 298 S103 229 -140 410Z"
        fill={`url(#${id}-fold)`}
      />
      <path
        d="M-140 333 C110 180 218 56 424 202 S700 404 945 245 S1140 29 1320 208"
        fill="none" stroke="#91e4d2" stroke-opacity=".5" stroke-width="1.4"
        vector-effect="non-scaling-stroke"
      />
      <path
        d="M-150 293 C100 95 218 7 430 175 S725 364 975 140 S1182 14 1340 150"
        fill="none" stroke="#a9d9f2" stroke-opacity=".46" stroke-width="1.1"
        vector-effect="non-scaling-stroke"
      />
      <path
        d="M-130 380 C110 219 225 105 415 254 S704 440 953 288 S1140 88 1330 244"
        fill="none" stroke="#b6a5f2" stroke-opacity=".45" stroke-width=".9"
        vector-effect="non-scaling-stroke"
      />
    </g>
    <g class="aurora-low">
      <path
        d="M-140 690 C154 504 324 579 556 643 S890 660 1048 508 S1270 422 1400 529
           L1400 800 L-140 800Z"
        fill={`url(#${id}-fold)`} opacity=".54"
      />
    </g>
  {:else if kind === 'orbital'}
    <defs>
      <radialGradient id={id + '-orbit-halo'}>
        <stop offset="0" stop-color="currentColor" stop-opacity=".22" />
        <stop offset=".56" stop-color="currentColor" stop-opacity=".08" />
        <stop offset="1" stop-color="currentColor" stop-opacity="0" />
      </radialGradient>
    </defs>
    <ellipse cx="905" cy="214" rx="305" ry="275" fill={`url(#${id}-orbit-halo)`} />
    <g fill="none" stroke="currentColor" stroke-width="1.5" opacity=".9">
      <circle cx="905" cy="214" r="105" opacity=".66" stroke-dasharray="2 9" />
      <circle cx="905" cy="214" r="198" opacity=".58" />
      <circle cx="905" cy="214" r="258" opacity=".48" stroke-dasharray="1 7" />
      <path d="M905 -88V516M603 214H1207" opacity=".27" stroke-dasharray="4 11" />
      <ellipse cx="905" cy="214" rx="281" ry="102" transform="rotate(-28 905 214)" opacity=".75" />
      <ellipse cx="905" cy="214" rx="233" ry="73" transform="rotate(42 905 214)" opacity=".66" />
      <path d="M-120 564Q105 396 292 583T680 684" opacity=".31" />
      <path d="M-120 586Q127 431 302 604T685 709" opacity=".25" stroke-dasharray="3 8" />
    </g>
    <g class="orbit-spin">
      <circle cx="905" cy="214" r="150" fill="none" stroke="currentColor" stroke-width="1.4" stroke-opacity=".62" />
      <circle cx="1055" cy="214" r="5" fill="currentColor" />
      <circle cx="1055" cy="214" r="12" fill="none" stroke="currentColor" stroke-opacity=".5" />
      <circle cx="799" cy="320" r="3.4" fill="#91b4ee" />
    </g>
    <g class="orbit-counter">
      <circle cx="905" cy="214" r="224" fill="none" stroke="currentColor" stroke-width="1.4" stroke-opacity=".56" />
      <circle cx="905" cy="-10" r="4.5" fill="#86c6e8" />
      <circle cx="681" cy="214" r="2.8" fill="currentColor" />
    </g>
    <g fill="currentColor">
      <circle cx="905" cy="214" r="6" />
      <circle cx="126" cy="494" r="3" opacity=".83" />
      <circle cx="303" cy="605" r="3.5" opacity=".8" />
      <circle cx="41" cy="230" r="1.7" opacity=".5" />
      <circle cx="389" cy="118" r="2" opacity=".5" />
      <circle cx="535" cy="428" r="2.3" opacity=".42" />
      <circle cx="1152" cy="568" r="2" opacity=".45" />
    </g>
  {:else}
    <defs>
      <linearGradient id={id + '-tidal-fill'} x1="0%" y1="17%" x2="90%" y2="84%">
        <stop offset="0" stop-color="#2faaa6" stop-opacity=".06" />
        <stop offset=".5" stop-color="currentColor" stop-opacity=".34" />
        <stop offset="1" stop-color="#76b9df" stop-opacity=".14" />
      </linearGradient>
      <linearGradient id={id + '-tidal-lines'} x1="0%" y1="0%" x2="100%" y2="60%">
        <stop offset="0" stop-color="#66c7bc" stop-opacity=".7" />
        <stop offset=".42" stop-color="currentColor" stop-opacity=".5" />
        <stop offset=".76" stop-color="#6fa9dc" stop-opacity=".82" />
        <stop offset="1" stop-color="#6fa9dc" stop-opacity=".24" />
      </linearGradient>
    </defs>
    <g class="tidal-flow">
      <path
        d="M-110 432 C160 193 327 229 515 347 S817 481 1025 270 S1260 138 1350 206
           L1350 820H-110Z"
        fill={`url(#${id}-tidal-fill)`}
      />
      {#each contours as d, i}
        <path
          {d}
          fill="none"
          stroke={`url(#${id}-tidal-lines)`}
          stroke-width={i % 4 === 0 ? 1.6 : 0.85}
          opacity={0.85 - i * 0.035}
          vector-effect="non-scaling-stroke"
        />
      {/each}
    </g>
    <path
      d="M-90 115 C125 12 220 85 398 174 S690 215 875 54"
      fill="none" stroke="#79c8bf" stroke-opacity=".35" stroke-width="1"
      stroke-dasharray="2 9" vector-effect="non-scaling-stroke"
    />
  {/if}
</svg>

<style>
  .scene {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
  .aurora-ribbon {
    animation: silk var(--scene-period) ease-in-out infinite alternate;
    transform-origin: 50% 35%;
  }
  .aurora-low {
    animation: silk var(--scene-period) ease-in-out infinite alternate-reverse;
    transform-origin: 50% 90%;
  }
  .orbit-spin,
  .orbit-counter {
    transform-box: view-box;
    transform-origin: 905px 214px;
    animation: orbit var(--scene-period) linear infinite;
  }
  .orbit-counter {
    animation-direction: reverse;
    animation-duration: calc(var(--scene-period) * 1.5);
  }
  .tidal-flow {
    animation: tide var(--scene-period) ease-in-out infinite alternate;
  }
  @keyframes silk {
    from { transform: translate(-8px, -12px) rotate(-2deg); }
    to { transform: translate(12px, 14px) rotate(2deg); }
  }
  @keyframes orbit {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
  @keyframes tide {
    from { transform: translate(-7px, 0); }
    to { transform: translate(9px, 15px); }
  }
  :global(.backdrop.paused) .scene :is(.aurora-ribbon, .aurora-low, .orbit-spin, .orbit-counter, .tidal-flow) {
    animation-play-state: paused;
  }
  @media (prefers-reduced-motion: reduce) {
    .scene :is(.aurora-ribbon, .aurora-low, .orbit-spin, .orbit-counter, .tidal-flow) {
      animation: none;
    }
  }
</style>
