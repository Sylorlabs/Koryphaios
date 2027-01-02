<script lang="ts">
  import { desktopCustomization } from '$lib/stores/desktop-customization.svelte';
  import { EXISTING_PROVIDER_ICON_PATHS } from './provider-icon-assets';
  import { base } from '$app/paths';
  import { providersStore } from '$lib/stores/providers.svelte';
  import { ACP_PROVIDER_PREFIX, agentIconColor } from '$lib/utils/agent-registry';

  interface Props {
    provider: string;
    size?: number;
    class?: string;
    oncontextmenu?: (event: MouseEvent) => void;
  }

  interface IconCandidate {
    src: string;
    themeAdaptive: boolean;
  }

  let { provider, size = 16, class: className = '', oncontextmenu }: Props = $props();

  // The Codex mark paints with `url(#...)`. That reference is resolved against
  // the document, so a hard-coded gradient id is shared by every instance on
  // the page. Once a sibling instance is removed (for example when the provider
  // search filter drops one of the two Codex cards), the surviving path keeps
  // pointing at the deleted gradient and the SVG spec renders it as nothing —
  // an empty tile rather than a logo. `$props.id()` mints a unique id per
  // component instance and, unlike a random string, is stable across SSR
  // hydration so the server and client agree on the reference.
  const codexGradientId = $props.id();
  // Provider identity and bundled Grok artwork remain unchanged. Only its spoken label changes.
  const iconLabel = $derived(provider.toLowerCase() === 'xai' ? 'SpaceXSI' : provider);

  const providerSlugMap: Record<string, string[]> = {
    anthropic: ['anthropic'],
    claude: ['claudecode', 'claude'],
    openai: ['openai'],
    beam: ['reflection'],
    google: ['google', 'google-brand'],
    aistudio: ['aistudio'],
    xai: ['xai'],
    openrouter: ['openrouter'],
    unorouter: ['unorouter'],
    hundredmillionseek: ['hundredmillionseek'],
    numes: ['numes'],
    ccode: ['ccode'],
    radeon: ['radeon'],
    runcrate: ['runcrate'],
    infron: ['infron'],
    hydralabs: ['hydralabs'],
    respan: ['respan'],
    experientiallabs: ['experientiallabs'],
    tokenharbor: ['tokenharbor'],
    inferhub: ['inferhub'],
    orcarouter: ['orcarouter'],
    bob: ['bob'],
    kiro: ['kiro'],
    junie: ['junie'],
    factory: ['factory'],
    goose: ['goose'],
    cortexcode: ['cortexcode'],
    amp: ['amp'],
    auggie: ['auggie'],
    autohand: ['autohand'],
    corust: ['corust'],
    'crow-cli': ['crow-cli'],
    deepagents: ['deepagents'],
    dimcode: ['dimcode'],
    dirac: ['dirac'],
    'fast-agent': ['fast-agent'],
    harn: ['harn'],
    kimchi: ['kimchi'],
    'minion-code': ['minion-code'],
    'muse-code': ['muse-code'],
    nova: ['nova'],
    'pi-acp': ['pi-acp'],
    poolside: ['poolside'],
    sigit: ['sigit'],
    stakpak: ['stakpak'],
    vtcode: ['vtcode'],
    apinex: ['apinex'],
    gwarden: ['gwarden'],
    tokenrouter: ['tokenrouter'],
    groq: ['groq'],
    digitalocean: ['digitalocean'],
    commandcode: ['commandcode'],
    togetherai: ['together', 'together-brand'],
    deepseek: ['deepseek'],
    mistralai: ['mistral'],
    mistral: ['mistral'],
    coarena: ['coarena'],
    crowllm: ['crowllm'],
    cohere: ['cohere'],
    perplexity: ['perplexity'],
    azure: ['azure'],
    azurecognitive: ['azureai', 'azure'],
    bedrock: ['bedrock'],
    vertexai: ['vertexai'],
    cloudflare: ['cloudflare'],
    vercel: ['vercel'],
    huggingface: ['huggingface'],
    replicate: ['replicate'],
    ollama: ['ollama'],
    qwen: ['qwen'],
    alibaba: ['alibaba'],
    'alibaba-cn': ['alibaba'],
    '302ai': ['ai302'],
    baichuan: ['baichuan'],
    minimax: ['minimax'],
    kimicode: ['kimicode', 'kimi'],
    omnirush: ['omnirush'],
    moonshot: ['moonshot'],
    stepfun: ['stepfun'],
    fireworks: ['fireworks'],
    deepinfra: ['deepinfra'],
    codex: ['codex'],
    'codex-auth': ['codex'],
    cortex: ['cortex', 'openai'],
    nebius: ['nebius'],
    together: ['together', 'together-brand'],
    upstage: ['upstage'],
    opencode: ['opencode'],
    opencodezen: ['opencode'],
    opencodego: ['opencode'],
    copilot: ['githubcopilot'],
    github: ['github'],
    gitlab: ['gitlab'],
    v0: ['v0'],
    local: ['local', 'lmstudio'],
    lmstudio: ['lmstudio'],
    nvidia: ['nvidia'],
    voyageai: ['voyage'],
    friendliai: ['friendli'],
    cortecs: ['cortecs'],
    // Catalog keys whose public asset uses a different brand slug.
    blackforestlabs: ['bfl'],
    stabilityai: ['stability'],
    'novita-ai': ['novita'],
    llama: ['meta', 'meta-brand'],
    'github-models': ['github'],
    cline: ['cline'],
    kilocode: ['kilocode'],
    cerebras: ['cerebras'],
    klingai: ['kling'],
    ionet: ['ionet'],
    ollamacloud: ['ollama'],
    firmware: ['firmware'],
    helicone: ['helicone'],
    llamacpp: ['llamacpp'],
    sapai: ['sapai'],
    stackit: ['stackit'],
    ovhcloud: ['ovhcloud'],
    scaleway: ['scaleway'],
    venice: ['venice'],
    zenmux: ['zenmux'],
    zai: ['zai'],
    antigravity: ['antigravity'],
    cursor: ['cursor'],
    qoder: ['qoder'],
    // Hermes Agent is Nous Research's product, so it uses that brand mark.
    hermes: ['nousresearch'],
    hyperbolic: ['hyperbolic'],
    portkey: ['portkey'],
    luma: ['luma'],
    fal: ['fal'],
    elevenlabs: ['elevenlabs'],
    deepgram: ['deepgram'],
    gladia: ['gladia'],
    assemblyai: ['assemblyai'],
    lmnt: ['lmnt'],
    modelscope: ['modelscope'],
    inference: ['inference'],
    submodel: ['submodel'],
    synthetic: ['synthetic'],
    moark: ['moark'],
    // Both WorkBuddy surfaces (cloud API + desktop app) share the official mark.
    workbuddy: ['workbuddy'],
    'workbuddy-desktop': ['workbuddy'],
    // DeepAI Code reuses the bundled LobeHub DeepAI mark.
    'deepai-code': ['deepai'],
    // Capy publishes no LobeHub-set asset; its official mark ships bundled
    // as capy-color.svg (copied unmodified from https://capy.ai/favicon.svg).
    capy: ['capy'],
  };

  // All monochrome (currentColor) SVGs render black inside an <img> tag
  // because the SVG's own context has no inherited color. They must be
  // inverted on dark backgrounds, so every monochrome candidate is
  // theme-adaptive by default. Color variants keep their original colors.
  const monochromeFirstProviders = new Set([
    'zai',
    'moonshot',
    'baseten',
    'nebius',
    'lmstudio',
    'zenmux',
    'grok',
    'opencode',
    'cursor',
    'qoder',
    'hermes',
    'cline',
    'kilocode',
    'hundredmillionseek',
    'numes',
    'infron',
    'radeon',
    'cerebras',
    'poe',
  ]);

  // This transparent monochrome mark keeps its legacy -color URL because it
  // is also published in provider display metadata. Classify the asset itself
  // rather than relying solely on the filename or recoloring custom uploads.
  const themeAdaptiveIconPaths = new Set([
    '/provider-icons/experientiallabs-color.svg',
  ]);

  const nonAdaptiveIconPaths = new Set([
    // CrowLLM's favicon is a full-color crow on a dark tile; inverting it in
    // dark mode would turn the mark into a white blob.
    '/provider-icons/crowllm.svg',
  ]);

  // Cortecs does not publish an icon through the bundled LobeHub set. Use the
  // avatar from its verified Hugging Face organization instead of a fabricated
  // fallback mark.
  // Entries may be a plain URL string (color icon, not theme-adaptive) or
  // { url, themeAdaptive } for monochrome icons that must be inverted in
  // dark mode.
  const officialProviderIcons: Record<string, string | { url: string; themeAdaptive: true }> = {
    // Served by Google on the live AI Studio application; this is the current
    // AI Studio ribbon, not the Gemini product mark.
    aistudio:
      'https://www.gstatic.com/images/branding/productlogos/ai_studio/v1/web-96dp/logo_ai_studio_color_1x_web_96dp.png',
    cortecs:
      'https://cdn-avatars.huggingface.co/v1/production/uploads/64158719bce2fed80ab26ebe/3kkigrx94iBGnQkER3EP2.png',
    // Current logo served by Qwen's official site. The bundled LobeHub asset
    // is the previous mark and is retained only as the offline fallback.
    qwen: 'https://qwenlm.github.io/img/logo.png',
    // These vendors do not publish a bundled LobeHub asset. Their first-party
    // marks keep a configured card from degrading into a generic placeholder.
    modal: 'https://modal.com/assets/favicon.svg',
    portkey: 'https://framerusercontent.com/images/pkFK3AGXHirogqiN67JGtlnMVM.png',
    gladia: 'https://gladia.io/favicon.svg',
    // LMNT's /lmnt.svg is a wide wordmark and becomes unreadably tiny in the
    // square provider badge. Their first-party site icon is the compact mark.
    lmnt: 'https://lmnt.com/icon.svg?icon.0f4f-dd3neeo5.svg',
    mem0: 'https://framerusercontent.com/images/2ys67ADJdvcyGmQnhp8vKWSq8.svg',
    letta: 'https://www.letta.com/assets/images/webclip.png',
    mixedbread: 'https://www.mixedbread.com/favicon.ico',
    siliconflow: 'https://siliconflow.cn/favicon.ico',
    abacus: 'https://abacus.ai/favicon.ico',
    requesty: 'https://www.requesty.ai/favicon.ico',
    synthetic: 'https://synthetic.new/favicon.ico',
    moark: { url: 'https://moark.ai/favicon.ico', themeAdaptive: true },
    prodia: { url: 'https://framerusercontent.com/images/mSECxGqYySTb64MVE0crc5q6z8k.png', themeAdaptive: true },
    deepgram: 'https://cdn.simpleicons.org/deepgram',
    vultr: 'https://cdn.simpleicons.org/vultr',
    wandb: 'https://cdn.simpleicons.org/weightsandbiases',
    // Omnirush's first-party compact mark.
    omnirush: 'https://omnirush.ai/brand/icon.png',
    // Capy's first-party mark. The bundled capy-color.svg is the offline
    // fallback (tried after this remote first choice).
    capy: 'https://capy.ai/favicon.svg',
    respan: 'https://www.respan.ai/favicon.ico',
  };

  let loadError = $state(false);
  let customLoadError = $state(false);
  let candidateIndex = $state(0);

  const unique = (values: string[]) => [...new Set(values.filter(Boolean))];

  const getSlugCandidates = (p: string) => {
    const normalized = p.toLowerCase();
    const mapped = providerSlugMap[normalized];
    return mapped ? unique(mapped) : [normalized];
  };

  const getIconCandidates = (p: string): IconCandidate[] => {
    const normalized = p.toLowerCase();
    const slugs = getSlugCandidates(normalized).filter(
      // Wordmark variants (-brand, -text) have wide, non-square viewBoxes
      // that render as a tiny sliver inside a square icon container. Only
      // the compact icon variants are suitable for small provider badges.
      (slug) => !slug.endsWith('-brand') && !slug.endsWith('-text'),
    );
    const candidates: IconCandidate[] = [];
    const seen = new Set<string>();
    const preferMonochrome = monochromeFirstProviders.has(normalized);

    const pushCandidate = (src: string, themeAdaptive: boolean, remote = false) => {
      if (seen.has(src) || (!remote && !EXISTING_PROVIDER_ICON_PATHS.has(src))) return;
      seen.add(src);
      // Local assets must respect the SvelteKit base path (e.g. /demo-app on
      // the koryphaios.com embed); remote URLs pass through untouched.
      candidates.push({
        src: remote ? src : `${base}${src}`,
        themeAdaptive:
          (themeAdaptive || themeAdaptiveIconPaths.has(src)) &&
          !nonAdaptiveIconPaths.has(src),
      });
    };

    const officialIcon = officialProviderIcons[normalized];
    if (officialIcon) {
      if (typeof officialIcon === 'string') {
        pushCandidate(officialIcon, false, true);
      } else {
        pushCandidate(officialIcon.url, officialIcon.themeAdaptive, true);
      }
    }

    const pushColorCandidates = () => {
      for (const slug of slugs) {
        pushCandidate(`/provider-icons/${slug}-color.svg`, false);
        pushCandidate(`/provider-icons/${slug}-color.png`, false);
        pushCandidate(`/provider-icons/${slug}-color.ico`, false);
        pushCandidate(`/provider-icons/lobehub/${slug}-color.svg`, false);
      }
    };

    const pushMonochromeCandidates = () => {
      for (const slug of slugs) {
        // Every monochrome SVG uses fill="currentColor", which resolves to
        // black inside an <img> tag. Mark them all as theme-adaptive so the
        // dark-mode CSS filter inverts them to white.
        pushCandidate(`/provider-icons/lobehub/${slug}.svg`, true);
        pushCandidate(`/provider-icons/${slug}.svg`, true);
      }
    };

    if (preferMonochrome) {
      pushMonochromeCandidates();
      pushColorCandidates();
    } else {
      pushColorCandidates();
      pushMonochromeCandidates();
    }

    return candidates;
  };

  const iconCandidates = $derived.by(() => getIconCandidates(provider));
  const currentCandidate = $derived.by(() => iconCandidates[candidateIndex] ?? null);
  const override = $derived(desktopCustomization.current.providerIcons?.find(icon => icon.provider === provider.toLowerCase()));
  const customIcon = $derived(providersStore.getCustomProviderIcon(provider));

  $effect(() => {
    provider;
    customIcon?.revision;
    candidateIndex = 0;
    loadError = false;
    customLoadError = false;
  });
</script>

{#if override}
  <span class={`provider-icon inline-flex shrink-0 items-center justify-center overflow-hidden ${className}`}
    style:width={`${size}px`} style:height={`${size}px`} style:font-size={`${size * 0.8}px`}
    style:color={override.color} role="img" aria-label={`${iconLabel} custom icon`} {oncontextmenu}
  >{override.glyph}</span>
{:else if customIcon && !customLoadError}
  <img
    src={customIcon.url}
    alt={`${iconLabel} custom logo`}
    width={size}
    height={size}
    class={`provider-icon custom-provider-icon ${customIcon.shape === 'circle' ? 'custom-provider-icon-circle' : ''} ${className}`}
    decoding="async"
    onerror={() => (customLoadError = true)}
    oncontextmenu={oncontextmenu}
  />
{:else if provider.toLowerCase() === 'codex' || provider.toLowerCase() === 'codex-auth'}
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    class={`provider-icon ${className}`}
    role="img"
    aria-label="Codex logo"
  >
    <path
      d="M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z"
      fill="url(#codex-app-gradient-{codexGradientId})"
    />
    <defs>
      <linearGradient id="codex-app-gradient-{codexGradientId}" x1="12" x2="12" y1="3" y2="21" gradientUnits="userSpaceOnUse">
        <stop stop-color="#b1a7ff" />
        <stop offset=".5" stop-color="#7a9dff" />
        <stop offset="1" stop-color="#3941ff" />
      </linearGradient>
    </defs>
  </svg>
{:else if provider.toLowerCase() === 'cerebras'}
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    class={`provider-icon cerebras-icon ${className}`}
    role="img"
    aria-label="Cerebras logo"
  >
    <path
      clip-rule="evenodd"
      d="M14.121 2.701a9.299 9.299 0 000 18.598V22.7c-5.91 0-10.7-4.791-10.7-10.701S8.21 1.299 14.12 1.299V2.7zm4.752 3.677A7.353 7.353 0 109.42 17.643l-.901 1.074a8.754 8.754 0 01-1.08-12.334 8.755 8.755 0 0112.335-1.08l-.901 1.075zm-2.255.844a5.407 5.407 0 00-5.048 9.563l-.656 1.24a6.81 6.81 0 016.358-12.043l-.654 1.24zM14.12 8.539a3.46 3.46 0 100 6.922v1.402a4.863 4.863 0 010-9.726v1.402z"
      fill="#f15a29"
      fill-rule="evenodd"
    />
    <path
      d="M15.407 10.836a2.24 2.24 0 00-.51-.409 1.084 1.084 0 00-.544-.152c-.255 0-.483.047-.684.14a1.58 1.58 0 00-.84.912c-.074.203-.11.416-.11.631 0 .218.036.43.11.631a1.594 1.594 0 00.84.913c.2.093.43.14.684.14.216 0 .417-.046.602-.135.188-.09.35-.225.475-.392l.928 1.006c-.14.14-.3.261-.482.363a3.367 3.367 0 01-1.083.38c-.17.026-.317.04-.44.04a3.315 3.315 0 01-1.182-.21 2.825 2.825 0 01-.961-.597 2.816 2.816 0 01-.644-.929 2.987 2.987 0 01-.238-1.21c0-.444.08-.847.238-1.21.15-.35.368-.666.643-.929.278-.261.605-.464.962-.596a3.315 3.315 0 011.182-.21c.355 0 .712.068 1.072.204.361.138.685.36.944.649l-.962.97z"
      fill="currentColor"
    />
  </svg>
{:else if provider.toLowerCase() === 'freebuff' || provider.toLowerCase() === 'codebuff'}
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    class={`provider-icon freebuff-icon ${className}`}
    role="img"
    aria-label={provider.toLowerCase() === 'codebuff' ? 'Codebuff logo' : 'Freebuff logo'}
  >
    <rect width="24" height="24" rx="5" fill="#1a1a1a" />
    <path
      d="M12 4.5c.3 2.2 1.1 3.8 2.4 5.1 1.3 1.3 2.9 2.1 5.1 2.4-2.2.3-3.8 1.1-5.1 2.4-1.3 1.3-2.1 2.9-2.4 5.1-.3-2.2-1.1-3.8-2.4-5.1-1.3-1.3-2.9-2.1-5.1-2.4 2.2-.3 3.8-1.1 5.1-2.4 1.3-1.3 2.1-2.9 2.4-5.1z"
      fill="#fff"
    />
  </svg>
{:else if provider.toLowerCase() === 'digitalocean'}
  <svg width={size} height={size} viewBox="0 0 24 24" class={`provider-icon ${className}`} role="img" aria-label="DigitalOcean logo">
    <circle cx="12" cy="12" r="10" fill="#0080ff" />
    <path d="M7 12a5 5 0 1 1 5 5H7v-5Z" fill="white" />
    <circle cx="7" cy="17" r="1.5" fill="white" />
    <circle cx="10.5" cy="17" r="1.5" fill="white" />
  </svg>
{:else if provider.toLowerCase() === 'tokenrouter'}
  <svg width={size} height={size} viewBox="0 0 24 24" class={`provider-icon ${className}`} role="img" aria-label="TokenRouter logo">
    <circle cx="12" cy="12" r="10" fill="#5b4bdb" />
    <path d="M6.5 9.5h7.25l-1.9-1.9 1.4-1.4L17.5 10l-4.25 3.8-1.4-1.4 1.9-1.9H6.5v-1Z" fill="white" />
    <path d="M17.5 14.5h-7.25l1.9 1.9-1.4 1.4L6.5 14l4.25-3.8 1.4 1.4-1.9 1.9h7.25v1Z" fill="#b9b5ff" />
  </svg>
{:else if !loadError && currentCandidate}
  <img
    src={currentCandidate.src}
    alt={`${iconLabel} logo`}
    width={size}
    height={size}
    class={`provider-icon ${currentCandidate.themeAdaptive ? 'theme-adaptive' : ''} ${className}`}
    loading="lazy"
    decoding="async"
    oncontextmenu={oncontextmenu}
    onerror={() => {
      if (candidateIndex < iconCandidates.length - 1) {
        candidateIndex += 1;
      } else {
        loadError = true;
      }
    }}
  />
{:else if provider.toLowerCase().startsWith(ACP_PROVIDER_PREFIX)}
  {@const acpId = provider.slice(ACP_PROVIDER_PREFIX.length)}
  {@const acpColor = agentIconColor({ id: acpId })}
  <div
    class={`provider-icon-placeholder ${className}`}
    style={`width: ${size}px; height: ${size}px; border-radius: 5px; background: color-mix(in srgb, ${acpColor} 18%, var(--color-surface-3)); color: ${acpColor}; font-size: ${Math.max(10, Math.round(size * 0.56))}px; font-weight: 700;`}
    role="img"
    aria-label={`${iconLabel} logo`}
    oncontextmenu={oncontextmenu}
  >
    {(acpId.trim().charAt(0) || 'A').toUpperCase()}
  </div>
{:else}
  <div class={`provider-icon-placeholder ${className}`} style="width: {size}px; height: {size}px;" role="img" aria-label={`${iconLabel} logo`} oncontextmenu={oncontextmenu}>
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <circle cx="12" cy="12" r="8" stroke="currentColor" stroke-width="1.5" fill="none" style="color: var(--color-text-muted);" />
      <circle cx="12" cy="12" r="3" fill="currentColor" style="color: var(--color-text-muted);" />
    </svg>
  </div>
{/if}

<style>
  .provider-icon {
    display: block;
    object-fit: contain;
    background: transparent;
    border: 0;
    border-radius: 0;
  }

  .provider-icon-placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .custom-provider-icon {
    object-fit: cover;
    border-radius: 26%;
  }

  .custom-provider-icon-circle {
    border-radius: 9999px;
  }

  .cerebras-icon {
    color: var(--color-text-primary);
  }

  :global(:root[data-theme='dark']) .theme-adaptive {
    filter: brightness(0) invert(1);
  }
</style>
