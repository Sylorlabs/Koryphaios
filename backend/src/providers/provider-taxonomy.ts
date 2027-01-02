// Provider taxonomy — static classification of the built-in provider ids:
// which ids are CLI harnesses, managed app-servers, local runtimes,
// non-chat backends, and dedicated capability providers; plus the generated
// human-readable labels and the deployment inference those sets drive.
//
// Extracted from `registry.ts` so the registry keeps lifecycle/credentials/
// streaming and this module owns pure, side-effect-free classification. All
// sets key on the canonical manifest ids in
// `shared/src/providers/ProviderManifest.ts`.

import { providerSupport, type ProviderAuthMode, type ProviderName } from '@koryphaios/shared';
import { BUILTIN_ACP_CLI_PROVIDER_NAMES } from './acp/builtin-cli-provider';
import type { ProviderDeployment } from './provider-display';

export const CLI_HARNESS_PROVIDERS = new Set<ProviderName>([
  'claude',
  'codex',
  'codebuddy',
  'grok',
  'antigravity',
  'cursor',
  'devin',
  'freebuff',
  'omnirush',
  'opencode',
  'qoder',
  'hermes',
  ...BUILTIN_ACP_CLI_PROVIDER_NAMES,
]);

// CLI harness providers that use a managed app-server instead of a CLI binary
// on PATH. They get the 'local' deployment but don't go through the standard
// cliAutoEnableCreds flow.
export const MANAGED_CLI_PROVIDERS = new Set<ProviderName>([
  'workbuddy-desktop',
  'deepai-code',
]);

export const LOCAL_PROVIDER_KEYS = new Set<ProviderName>([
  'local',
  'ollama',
  'lmstudio',
  'llamacpp',
]);

/** Built-ins whose APIs are not chat-completions contracts. */
export const UNSUPPORTED_CHAT_PROVIDER_NAMES = new Set<ProviderName>([
  'replicate',
  'modal',
  'luma',
  'fal',
  'elevenlabs',
  'deepgram',
  'gladia',
  'assemblyai',
  'lmnt',
  'voyageai',
  'mixedbread',
  'mem0',
  'letta',
  'blackforestlabs',
  'klingai',
  'prodia',
]);

/**
 * Providers that are genuinely configurable and verifiable but deliberately
 * expose no generic chat adapter. Membership means:
 *   - `unavailableProviderReason()` does not block them (only matters for names
 *     that are also in UNSUPPORTED_CHAT_PROVIDER_NAMES), and
 *   - a verified credential still resolves to connectionState 'verified', which
 *     is what unlocks the model selector for a provider whose `isAvailable()`
 *     is false.
 *
 * Two populations live here:
 *  - Audio/transcription backends (`deepgram`, `assemblyai`) reached through the
 *    dedicated voice route.
 *  - Media, retrieval, and memory backends reached through a capability adapter
 *    in `providers/capabilities/`. Their credentials are verified against that
 *    adapter's own endpoint rather than a chat models list, because none of them
 *    publishes a chat-completions surface.
 *
 * `hoplite` also qualifies but for a third reason: its org API key verifies
 * against /api/projects and it publishes a per-thread model catalog, but a
 * Hoplite thread is a delegated remote/local agent run rather than a chat
 * completion.
 */
export const DEDICATED_CAPABILITY_PROVIDER_NAMES = new Set<ProviderName>([
  'deepgram',
  'assemblyai',
  'hoplite',
  'luma',
  'klingai',
  'prodia',
  'replicate',
  'lmnt',
  'voyageai',
  'mem0',
  'letta',
]);

export function unsupportedChatReason(name: ProviderName): string | undefined {
  if (!UNSUPPORTED_CHAT_PROVIDER_NAMES.has(name)) return undefined;
  return `${generateProviderLabel(String(name))} is not available as a chat provider in this build. Its non-chat API requires a dedicated capability adapter; no generic chat fallback will be used.`;
}

export function unavailableProviderReason(name: ProviderName): string | undefined {
  if (name === 'github-models') return providerSupport(name).note;
  return DEDICATED_CAPABILITY_PROVIDER_NAMES.has(name) ? undefined : unsupportedChatReason(name);
}

export function inferProviderDeployment(
  name: ProviderName,
  authMode: ProviderAuthMode,
  isCustom: boolean,
  hasDisplayDeployment?: ProviderDeployment,
): ProviderDeployment {
  if (hasDisplayDeployment) return hasDisplayDeployment;
  if (
    LOCAL_PROVIDER_KEYS.has(name) ||
    CLI_HARNESS_PROVIDERS.has(name) ||
    MANAGED_CLI_PROVIDERS.has(name)
  )
    return 'local';
  if (String(name).startsWith('remote-')) return 'cloud';
  if (isCustom) return 'api';
  if (authMode === 'base_url_only') return 'local';
  return 'api';
}

/**
 * Generate a human-readable display label from a provider's machine name.
 * Used when no explicit label is defined in PROVIDER_DISPLAY, so every
 * provider in PROVIDER_CONFIGS gets a readable label without a hardcoded list.
 *
 *   '302ai'        -> '302.ai'
 *   'opencodezen'  -> 'OpenCode Zen'
 *   'codex-auth'   -> 'Codex Auth'
 *   'novita-ai'    -> 'Novita AI'
 *   'togetherai'   -> 'Together AI'
 *   'huggingface'  -> 'HuggingFace'
 */
export function generateProviderLabel(name: string): string {
  // Special-case a few names where naive splitting looks wrong.
  const SPECIAL: Record<string, string> = {
    '302ai': '302.ai',
    aistudio: 'Google AI Studio',
    huggingface: 'HuggingFace',
    ollamacloud: 'Ollama Cloud',
    opencode: 'OpenCode',
    opencodezen: 'OpenCode Zen',
    opencodego: 'OpenCode Go',
    blackforestlabs: 'Black Forest Labs',
    klingai: 'Kling AI',
    novitaai: 'Novita AI',
    novita: 'Novita AI',
    'novita-ai': 'Novita AI',
    togetherai: 'Together AI',
    together: 'Together AI',
    zai: 'ZAI',
    xai: 'SpaceXSI',
    groq: 'Groq',
    'codex-auth': 'Codex Auth',
    kimicode: 'Kimi Code',
    moonshot: 'Moonshot AI',
    mixedbread: 'Mixedbread',
    mem0: 'Mem0',
    letta: 'Letta',
    prodia: 'Prodia',
    gladia: 'Gladia',
    lmnt: 'LMNT',
    fal: 'Fal',
    luma: 'Luma',
    poe: 'Poe',
    workbuddy: 'WorkBuddy',
    'workbuddy-desktop': 'WorkBuddy Desktop',
    'deepai-code': 'DeepAI Code',
    capy: 'Capy',
    moark: 'Moark',
    wandb: 'Weights & Biases',
    submodel: 'SubModel',
    synthetic: 'Synthetic',
    inference: 'Inference.net',
    requesty: 'Requesty',
    vultr: 'Vultr',
    abacus: 'Abacus',
    llama: 'Meta Llama',
    friendli: 'Friendli',
    voyageai: 'Voyage AI',
    perplexity: 'Perplexity',
    elevenlabs: 'ElevenLabs',
    assemblyai: 'AssemblyAI',
    deepgram: 'Deepgram',
    nvidia: 'NVIDIA NIM',
    upstage: 'Upstage',
    siliconflow: 'SiliconFlow',
    stepfun: 'StepFun',
    modelscope: 'ModelScope',
    qwen: 'Qwen',
    hyperbolic: 'Hyperbolic',
    deepinfra: 'DeepInfra',
    ionet: 'IO.net',
    fireworks: 'Fireworks AI',
    cerebras: 'Cerebras',
    cortecs: 'Cortecs',
    minimax: 'MiniMax',
    nebius: 'Nebius',
    scaleway: 'Scaleway',
    ovhcloud: 'OVHcloud',
    stackit: 'STACKIT',
    venice: 'Venice AI',
    zenmux: 'ZenMux',
    baseten: 'Baseten',
    helicone: 'Helicone',
    portkey: 'Portkey',
    modal: 'Modal',
    replicate: 'Replicate',
    cloudflare: 'Cloudflare',
    vercel: 'Vercel',
    mistral: 'Mistral AI',
    cohere: 'Cohere',
    // Well-known providers that need proper capitalization.
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    openrouter: 'OpenRouter',
    unorouter: 'UnoRouter',
    experientiallabs: 'Experiential Labs',
    hundredmillionseek: '100MillionSeek',
    numes: 'Numes',
    ccode: 'CCode',
    infron: 'Infron',
    hydralabs: 'HydraLabs',
    inferhub: 'InferHub',
    orcarouter: 'OrcaRouter',
    bob: 'IBM Bob',
    crowllm: 'CrowLLM',
    radeon: 'AMD Radeon Cloud',
    runcrate: 'Runcrate',
    google: 'Google',
    copilot: 'GitHub Copilot',
    azure: 'Azure OpenAI',
    bedrock: 'AWS Bedrock',
    vertexai: 'Vertex AI',
    local: 'Local (custom endpoint)',
    ollama: 'Ollama',
    lmstudio: 'LM Studio',
    llamacpp: 'Llama.cpp',
    deepseek: 'DeepSeek',
    claude: 'Claude Code',
    qoder: 'Qoder',
    hermes: 'Hermes Agent',
    kiro: 'Kiro CLI',
    junie: 'Junie',
    factory: 'Factory Droid',
    goose: 'Goose',
    cortexcode: 'Cortex Code',
    amp: 'Amp',
    auggie: 'Auggie CLI',
    hoplite: 'Hoplite',
    azurecognitive: 'Azure Cognitive',
    sapai: 'SAP AI',
    gitlab: 'GitLab Duo',
    omnirush: 'Omnirush',
  };
  if (SPECIAL[name]) return SPECIAL[name];

  // Generic: split on hyphens and camelCase boundaries, title-case each part.
  const parts = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[-_]/)
    .map((part) => {
      if (part.length <= 3) return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    });
  return parts.join(' ');
}
