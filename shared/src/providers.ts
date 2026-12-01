// Real Provider Definitions - Only actually implemented providers

export const ProviderName = {
  // Frontier (Major providers with full implementations)
  Anthropic: 'anthropic',
  OpenAI: 'openai',
  Google: 'google',
  AIStudio: 'aistudio',
  XAI: 'xai',

  // Aggregators (OpenAI-compatible APIs)
  OpenRouter: 'openrouter',
  UnoRouter: 'unorouter',
  TokenRouter: 'tokenrouter',
  ExperientialLabs: 'experientiallabs',
  HundredMillionSeek: 'hundredmillionseek',
  Numes: 'numes',
  CCode: 'ccode',
  Coarena: 'coarena',
  CrowLLM: 'crowllm',
  RadeonCloud: 'radeon',
  Runcrate: 'runcrate',
  TokenHarbor: 'tokenharbor',
  Logfare: 'logfare',
  APInex: 'apinex',
  Gwarden: 'gwarden',
  Respan: 'respan',
  Groq: 'groq',
  DigitalOcean: 'digitalocean',
  CommandCode: 'commandcode',
  Cline: 'cline',

  // Hosted API-key providers
  Beam: 'beam',

  // Auth-only providers (CLI-based)
  Claude: 'claude',
  Codex: 'codex',
  KimiCode: 'kimicode',
  CodexAuth: 'codex-auth',
  Grok: 'grok',
  CodeBuddy: 'codebuddy',
  Antigravity: 'antigravity',
  Cursor: 'cursor',
  Devin: 'devin',
  Hoplite: 'hoplite',
  Copilot: 'copilot',
  Freebuff: 'freebuff',
  Codebuff: 'codebuff',
  OpenCodeCli: 'opencode',

  // Curated coding models (OpenCode Zen)
  OpenCodeZen: 'opencodezen',
  OpenCodeGo: 'opencodego',

  // Enterprise
  Azure: 'azure',
  Bedrock: 'bedrock',
  VertexAI: 'vertexai',

  // Local/Custom endpoints (OpenAI-compatible)
  Local: 'local',
  Ollama: 'ollama',

  // OpenCode parity — API-key or base-URL providers (OpenAI-compatible unless noted)
  A302AI: '302ai',
  AzureCognitive: 'azurecognitive',
  Baseten: 'baseten',
  Cerebras: 'cerebras',
  Cloudflare: 'cloudflare',
  DeepSeek: 'deepseek',
  DeepInfra: 'deepinfra',
  Fireworks: 'fireworks',
  GitLab: 'gitlab',
  HuggingFace: 'huggingface',
  Helicone: 'helicone',
  LlamaCpp: 'llamacpp',
  IoNet: 'ionet',
  LMStudio: 'lmstudio',
  Mistral: 'mistral',
  Moonshot: 'moonshot',
  MiniMax: 'minimax',
  Nebius: 'nebius',
  OllamaCloud: 'ollamacloud',
  SAPAI: 'sapai',
  Stackit: 'stackit',
  OVHcloud: 'ovhcloud',
  Scaleway: 'scaleway',
  TogetherAI: 'togetherai',
  Venice: 'venice',
  Vercel: 'vercel',
  ZAI: 'zai',
  ZenMux: 'zenmux',
  Poe: 'poe',
  WorkBuddy: 'workbuddy',
  // WorkBuddy AI desktop app (com.workbuddy.workbuddy-ai) — runs the app's own
  // host runtime (sidecar + bundled CLI in --serve mode), distinct from the
  // standalone CodeBuddy CLI and from the WorkBuddy cloud API (`workbuddy`).
  WorkBuddyDesktop: 'workbuddy-desktop',
} as const;

export type ProviderName = (typeof ProviderName)[keyof typeof ProviderName] | string;

export const IMPLEMENTED_PROVIDERS: ProviderName[] = [
  'anthropic',
  'claude',
  'codex',
  'codebuddy',
  'codex-auth',
  'grok',
  'antigravity',
  'cline',
  'cursor',
  'devin',
  'hoplite',
  'openai',
  'beam',
  'google',
  'aistudio',
  'xai',
  'openrouter',
  'unorouter',
  'tokenrouter',
  'experientiallabs',
  'hundredmillionseek',
  'numes',
  'ccode',
  'coarena',
  'crowllm',
  'radeon',
  'runcrate',
  'tokenharbor',
  'logfare',
  'apinex',
  'gwarden',
  'respan',
  'groq',
  'digitalocean',
  'commandcode',
  'copilot',
  'freebuff',
  'codebuff',
  'opencode',
  'opencodezen',
  'opencodego',
  'azure',
  'bedrock',
  'vertexai',
  'local',
  'ollama',
  '302ai',
  'azurecognitive',
  'baseten',
  'cerebras',
  'cloudflare',
  'deepseek',
  'deepinfra',
  'fireworks',
  'gitlab',
  'huggingface',
  'helicone',
  'llamacpp',
  'ionet',
  'lmstudio',
  'kimicode',
  'moonshot',
  'minimax',
  'nebius',
  'mistral',
  'ollamacloud',
  'sapai',
  'stackit',
  'ovhcloud',
  'scaleway',
  'togetherai',
  'venice',
  'vercel',
  'zai',
  'zenmux',
  'poe',
  'notion',
  'workbuddy',
  'workbuddy-desktop',
];

/**
 * Built-in providers that have shut down and been removed. A persisted entry
 * for one of these is dropped at config load instead of failing validation, so
 * an upgrade cannot leave the app unbootable because of a dead provider.
 */
export const RETIRED_PROVIDER_NAMES: ReadonlySet<string> = new Set(['vyceai', 'gemini-cli']);

export type ModelTier = 'flagship' | 'fast' | 'cheap' | 'reasoning';

export interface ModelDef {
  id: string;
  name: string;
  provider: ProviderName;
  /** Model ID sent to the API. Defaults to `id` if omitted. */
  apiModelId?: string;
  contextWindow: number;
  maxOutputTokens: number;
  costPerMInputTokens?: number;
  costPerMOutputTokens?: number;
  costPerMInputCached?: number;
  costPerMOutputCached?: number;
  /** Vendor-reported numeric quota factor (e.g. 100MillionSeek's
   *  `quota_multiplier`). Kept as reported; never converted into a price. */
  quotaMultiplier?: number;
  canReason?: boolean;
  supportsAttachments?: boolean;
  supportsStreaming?: boolean;
  tier?: ModelTier;
  isGeneric?: boolean;
  /** Whether this model is deprecated and should not be used for new sessions */
  deprecated?: boolean;
  /** For alias-based CLI models: the real resolved model ID (e.g. 'claude-opus-4-8' for alias 'opus') */
  realModelId?: string;
  vision?: boolean;
  functionCall?: boolean;
  contextVerified?: boolean;
}

export interface ProviderConfig {
  name: ProviderName;
  apiKey?: string;
  authToken?: string;
  baseUrl?: string;
  disabled: boolean;
  /** List of model IDs enabled by the user. If empty or undefined, all are enabled. */
  selectedModels?: string[];
  /** Whether to skip the model selection dialog in the future. */
  hideModelSelector?: boolean;
  lastVerifiedAt?: number;
  lastVerificationScope?: 'credential' | 'account' | 'endpoint' | 'catalog' | 'runtime';
  headers?: Record<string, string>;
  /** Explicit provider deployment identifier; never inferred from a base-model catalog. */
  deployment?: string;
}

export type ProviderAuthMode =
  'api_key' | 'auth_only' | 'api_key_or_auth' | 'base_url_only' | 'env_auth';

/** Maps provider names to their authentication modes */
export const PROVIDER_AUTH_MODES: Record<ProviderName, ProviderAuthMode> = {
  anthropic: 'api_key',
  claude: 'auth_only',
  codex: 'auth_only',
  'codex-auth': 'auth_only',
  grok: 'auth_only',
  cursor: 'auth_only',
  devin: 'auth_only',
  openai: 'api_key',
  beam: 'api_key',
  google: 'api_key',
  aistudio: 'api_key',
  xai: 'api_key',
  openrouter: 'api_key',
  unorouter: 'api_key',
  tokenrouter: 'api_key',
  experientiallabs: 'api_key',
  hundredmillionseek: 'api_key',
  numes: 'api_key',
  ccode: 'api_key',
  coarena: 'api_key',
  crowllm: 'api_key',
  radeon: 'api_key',
  runcrate: 'api_key',
  tokenharbor: 'api_key',
  logfare: 'api_key',
  apinex: 'api_key',
  gwarden: 'api_key',
  respan: 'api_key',
  groq: 'api_key',
  digitalocean: 'api_key',
  commandcode: 'api_key',
  copilot: 'auth_only',
  freebuff: 'auth_only',
  opencode: 'auth_only',
  codebuff: 'api_key',
  hoplite: 'api_key',
  opencodezen: 'api_key',
  opencodego: 'api_key',
  azure: 'api_key_or_auth',
  bedrock: 'env_auth',
  vertexai: 'api_key',
  local: 'base_url_only',
  ollama: 'base_url_only',
  '302ai': 'api_key',
  azurecognitive: 'api_key',
  baseten: 'api_key',
  cerebras: 'api_key',
  cloudflare: 'api_key',
  deepseek: 'api_key',
  deepinfra: 'api_key',
  fireworks: 'api_key',
  gitlab: 'api_key',
  huggingface: 'api_key',
  helicone: 'api_key',
  llamacpp: 'base_url_only',
  ionet: 'api_key',
  lmstudio: 'base_url_only',
  kimicode: 'auth_only',
  moonshot: 'api_key',
  minimax: 'api_key',
  nebius: 'api_key',
  mistral: 'api_key',
  ollamacloud: 'api_key',
  sapai: 'api_key',
  stackit: 'api_key',
  ovhcloud: 'api_key',
  scaleway: 'api_key',
  togetherai: 'api_key',
  venice: 'api_key',
  vercel: 'api_key',
  zai: 'api_key',
  zenmux: 'api_key',
  poe: 'api_key',
  cline: 'api_key',
  notion: 'api_key',
  workbuddy: 'api_key',
  // The desktop app owns auth (its runtime inherits the desktop login
  // context); no separate credential is entered in Koryphaios.
  'workbuddy-desktop': 'auth_only',
};

/** Environment variable mappings for providers */
export const PROVIDER_ENV_VARS: Record<
  ProviderName,
  { apiKey?: string; baseUrl?: string; authToken?: string }
> = {
  anthropic: { apiKey: 'ANTHROPIC_API_KEY' },
  claude: { authToken: 'CLAUDE_CODE_OAUTH_TOKEN' },
  openai: { apiKey: 'OPENAI_API_KEY' },
  beam: { apiKey: 'REFLECTION_API_KEY' },
  grok: { authToken: 'GROK_CODE_XAI_API_KEY' },
  google: { apiKey: 'GOOGLE_API_KEY' },
  aistudio: { apiKey: 'GEMINI_API_KEY' },
  xai: { apiKey: 'XAI_API_KEY' },
  openrouter: { apiKey: 'OPENROUTER_API_KEY', baseUrl: 'OPENROUTER_BASE_URL' },
  unorouter: { apiKey: 'UNOROUTER_API_KEY' },
  cline: { apiKey: 'CLINE_API_KEY' },
  tokenrouter: { apiKey: 'TOKENROUTER_API_KEY' },
  experientiallabs: { apiKey: 'EXPERIENTIALLABS_API_KEY' },
  hundredmillionseek: { apiKey: 'HUNDREDMILLIONSEEK_API_KEY' },
  numes: { apiKey: 'NUMES_API_KEY' },
  ccode: { apiKey: 'CCODE_API_KEY' },
  coarena: { apiKey: 'COARENA_API_KEY' },
  crowllm: { apiKey: 'CROWLLM_API_KEY' },
  // AMD documents `RADEON_API_KEY` in its quickstart; tutorials also use
  // `AMD_API_KEY`, so both are accepted when resolving the stored key.
  radeon: { apiKey: 'RADEON_API_KEY' },
  runcrate: { apiKey: 'RUNCRATE_API_KEY' },
  tokenharbor: { apiKey: 'TOKENHARBOR_API_KEY' },
  logfare: { apiKey: 'LOGFARE_API_KEY' },
  apinex: { apiKey: 'APINEX_API_KEY' },
  gwarden: { apiKey: 'GWARDEN_API_KEY' },
  respan: { apiKey: 'RESPAN_API_KEY' },
  groq: { apiKey: 'GROQ_API_KEY' },
  digitalocean: { apiKey: 'DIGITALOCEAN_API_KEY' },
  commandcode: { apiKey: 'COMMAND_CODE_API_KEY' },
  copilot: { authToken: 'GITHUB_TOKEN' },
  freebuff: {},
  opencode: {},
  codebuff: { apiKey: 'CODEBUFF_API_KEY' },
  hoplite: { apiKey: 'HOPLITE_API_KEY' },
  opencodezen: { apiKey: 'OPENCODE_ZEN_API_KEY' },
  opencodego: { apiKey: 'OPENCODE_GO_API_KEY' },
  azure: { apiKey: 'AZURE_OPENAI_API_KEY', baseUrl: 'AZURE_OPENAI_ENDPOINT' },
  bedrock: {}, // Uses AWS credentials
  vertexai: { apiKey: 'GOOGLE_VERTEX_AI_API_KEY' },
  local: { baseUrl: 'LOCAL_ENDPOINT' },
  ollama: { baseUrl: 'OLLAMA_BASE_URL' },
  codex: { authToken: 'CODEX_AUTH_TOKEN' },
  '302ai': { apiKey: 'A302AI_API_KEY' },
  azurecognitive: { apiKey: 'AZURE_COGNITIVE_API_KEY', baseUrl: 'AZURE_COGNITIVE_RESOURCE_URL' },
  baseten: { apiKey: 'BASETEN_API_KEY' },
  cerebras: { apiKey: 'CEREBRAS_API_KEY' },
  cloudflare: { apiKey: 'CLOUDFLARE_API_TOKEN' },
  deepseek: { apiKey: 'DEEPSEEK_API_KEY' },
  deepinfra: { apiKey: 'DEEPINFRA_API_KEY' },
  fireworks: { apiKey: 'FIREWORKS_API_KEY' },
  gitlab: { apiKey: 'GITLAB_API_KEY', baseUrl: 'GITLAB_BASE_URL' },
  huggingface: { apiKey: 'HUGGINGFACE_API_KEY' },
  helicone: { apiKey: 'HELICONE_API_KEY' },
  llamacpp: { baseUrl: 'LLAMACPP_BASE_URL' },
  ionet: { apiKey: 'IONET_API_KEY' },
  lmstudio: { baseUrl: 'LMSTUDIO_BASE_URL' },
  kimicode: { authToken: 'KIMI_CODE_AUTH_TOKEN' },
  moonshot: { apiKey: 'MOONSHOT_API_KEY' },
  minimax: { apiKey: 'MINIMAX_API_KEY' },
  nebius: { apiKey: 'NEBIUS_API_KEY' },
  mistral: { apiKey: 'MISTRAL_API_KEY' },
  ollamacloud: { apiKey: 'OLLAMA_CLOUD_API_KEY' },
  sapai: { apiKey: 'AICORE_SERVICE_KEY' },
  stackit: { apiKey: 'STACKIT_API_KEY' },
  ovhcloud: { apiKey: 'OVHCLOUD_API_KEY' },
  scaleway: { apiKey: 'SCALEWAY_API_KEY' },
  togetherai: { apiKey: 'TOGETHER_API_KEY' },
  venice: { apiKey: 'VENICE_API_KEY' },
  vercel: { apiKey: 'VERCEL_AI_API_KEY' },
  zai: { apiKey: 'ZAI_API_KEY' },
  zenmux: { apiKey: 'ZENMUX_API_KEY' },
  poe: { apiKey: 'POE_API_KEY' },
  notion: { apiKey: 'NOTION_API_KEY' },
  workbuddy: { apiKey: 'WORKBUDDY_API_KEY' },
  // Auth flows through the desktop app's own login state (shared CodeBuddy
  // home); no dedicated env key. WORKBUDDY_DESKTOP_APP_PATH only pins the
  // install root for discovery.
  'workbuddy-desktop': {},
};
