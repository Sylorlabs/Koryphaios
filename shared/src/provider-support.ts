import type { ProviderName } from './providers/ProviderNames';

export type ProviderSupportTier = 'certified' | 'compatible' | 'preview' | 'unavailable';

export type ProviderCapabilityKind =
  | 'chat'
  | 'coding-agent'
  | 'local-runtime'
  | 'gateway'
  | 'image'
  | 'video'
  | 'audio'
  | 'embedding'
  | 'rerank'
  | 'memory'
  | 'async-agent';

export type ProviderEvidenceKind =
  | 'live-release-matrix'
  | 'provider-specific-contract'
  | 'openai-compatible-contract'
  | 'cli-contract'
  | 'capability-adapter-contract'
  | 'explicitly-blocked';

export interface ProviderSupportRecord {
  tier: ProviderSupportTier;
  capabilities: ProviderCapabilityKind[];
  evidence: ProviderEvidenceKind;
  /** User-facing explanation of what the tier proves and does not prove. */
  note: string;
  /** Upstream CLI/API version last reflected in the adapter, when versioned. */
  testedUpstreamVersion?: string;
}

const compatible = (
  capabilities: ProviderCapabilityKind[],
  evidence: ProviderEvidenceKind,
  note = 'The adapter has provider-specific or protocol-level contract coverage. A local verification still does not prove account entitlement, quota, or model access.',
): ProviderSupportRecord => ({ tier: 'compatible', capabilities, evidence, note });

const preview = (
  capabilities: ProviderCapabilityKind[],
  evidence: ProviderEvidenceKind,
  note: string,
  testedUpstreamVersion?: string,
): ProviderSupportRecord => ({
  tier: 'preview',
  capabilities,
  evidence,
  note,
  ...(testedUpstreamVersion && { testedUpstreamVersion }),
});

const unavailable = (
  capabilities: ProviderCapabilityKind[],
  note: string,
): ProviderSupportRecord => ({
  tier: 'unavailable',
  capabilities,
  evidence: 'explicitly-blocked',
  note,
});

/**
 * A provider reached through a dedicated non-chat capability adapter (image,
 * video, audio, embedding, rerank, memory). Tier is Preview until the adapter
 * has passed a live release matrix; the adapter being present never implies
 * account entitlement, quota, or that a given model is available to the user.
 */
const capabilityAdapter = (
  capabilities: ProviderCapabilityKind[],
  note: string,
  testedUpstreamVersion?: string,
): ProviderSupportRecord => ({
  tier: 'preview',
  capabilities,
  evidence: 'capability-adapter-contract',
  note,
  ...(testedUpstreamVersion && { testedUpstreamVersion }),
});

/**
 * Release support truth. Connection state is deliberately separate: a
 * provider may verify successfully on one machine while remaining Preview for
 * the release because its moving CLI/API surface has not passed the complete
 * cross-platform live matrix. Nothing becomes Certified implicitly.
 */
export const PROVIDER_SUPPORT: Readonly<Record<string, ProviderSupportRecord>> = {
  anthropic: compatible(['chat'], 'provider-specific-contract'),
  openai: compatible(['chat', 'image', 'audio'], 'provider-specific-contract'),
  beam: preview(
    ['chat'],
    'openai-compatible-contract',
    'Reflection AI uses the documented OpenAI-compatible Chat Completions and Models endpoints with Bearer API-key authentication. Models come from the live catalog; live account and runtime qualification is still required.',
  ),
  google: compatible(['chat'], 'provider-specific-contract'),
  aistudio: compatible(['chat'], 'provider-specific-contract'),
  xai: compatible(['chat'], 'openai-compatible-contract'),
  openrouter: compatible(['chat', 'gateway'], 'openai-compatible-contract'),
  unorouter: compatible(['chat', 'gateway'], 'openai-compatible-contract'),
  tokenrouter: compatible(['chat', 'gateway'], 'openai-compatible-contract'),
  experientiallabs: compatible(['chat', 'gateway'], 'openai-compatible-contract'),
  hundredmillionseek: preview(
    ['chat'],
    'openai-compatible-contract',
    '100MillionSeek is an OpenAI-compatible Chat Completions host whose authenticated /v1/models catalog reports each model’s real context window, output limit, vendor price label and quota multiplier. Live-verified against 100milionseek.top: authenticated catalog, streaming SSE, tool calls and usage reporting. The catalog does not report vision or reasoning support, so neither is claimed. Its structured-questions endpoint (JEV, /v1/systemone) is not a chat contract and is deliberately not offered as a chat model.',
  ),
  numes: preview(
    ['chat', 'gateway'],
    'openai-compatible-contract',
    'Numes is an OpenAI-compatible multi-model gateway with an OpenRouter-shaped /api/v1/models catalog: real context and output limits, per-token USD pricing (input, output, cache read), reasoning effort ladders, modalities and supported parameters all come from the live catalog rather than a table. Live-verified against api.numes.ai/api/v1: catalog, streaming, tool calls and reasoning controls on a zero-priced model. Paid-model turns were not executed because the verification key had no credit, so account entitlement for every listed model is not claimed.',
  ),
  ccode: preview(
    ['chat', 'gateway'],
    'openai-compatible-contract',
    'CCode is an OpenAI- and Anthropic-compatible multi-model gateway at api.ccode.si. Koryphaios uses Chat Completions. The authenticated GET /v1/models catalog is the sole catalog source: it is plan-entitled and publishes the model names, per-million prices, context windows and output limits; any effort ladders, modalities, tool support or parameters are consumed only when that live catalog states them. GET /v1/key and /v1/limits are wired into the billing view. A Free-plan key was live-verified on 2026-11-28: /models authenticates but returns zero rows because CCode documents that external tools require Starter or Pro, so no hardcoded fallback is ever shown. Paid-plan chat, streaming, tool calls and per-model entitlement still require live verification.',
  ),
  infron: preview(
    ['chat', 'gateway'],
    'openai-compatible-contract',
    'Infron is an OpenAI-compatible gateway on one key. Live-verified on 2026-11-30 against llm.onerouter.pro/v1: the catalog (307 chat rows among 564) with context windows, output limits, modalities and per-tier USD prices; 401 on an invalid key; /v1/balance; and request-type validation for temperature, top_p, frequency_penalty, presence_penalty, seed and max_tokens. Reasoning support comes from Infron’s marketplace tags and the upstream labs’ metadata. No completion was executed because the verification account had a zero balance, so streaming, reasoning output, tool calls, usage cost and per-model availability are not attested.',
  ),
  coarena: preview(
    ['chat', 'gateway'],
    'openai-compatible-contract',
    'Coarena serves an OpenAI-compatible /api/v1 surface on one key. Its public /models catalog was read live on 2026-11-17: 20 models, each with real context and output limits, vision/tools/reasoning flags and a reasoning_effort ladder, which this adapter consumes instead of a table. /credits and /limits are wired into the billing view for the account’s real balance and daily usage. Those authenticated endpoints, chat streaming and tool calls were not executed here because no Coarena key was available, so account entitlement, quota and per-model access are not claimed. Every catalog row publishes zero pricing, while only some models are free, so no per-token price or free claim is derived from the catalog.',
  ),
  crowllm: preview(
    ['chat', 'gateway'],
    'openai-compatible-contract',
    'CrowLLM is an OpenAI-compatible gateway on one key, and also speaks Anthropic- and Gemini-shaped requests on the same host. Its public /v1/models catalog was read live on 2026-11-17: 219+ model ids across 20 publishers, all advertising the openai endpoint type. The catalog publishes no context windows, output limits, per-token prices or capability matrix, so none are claimed; only the explicit :free suffix becomes a zero price and -thinking ids expose the documented low/medium/high reasoning effort. The standard One API billing routes answer 401 unauthenticated, and authenticated chat, streaming, usage and tool calls were not executed here because no CrowLLM key was available.',
  ),
  radeon: preview(
    ['chat', 'gateway'],
    'openai-compatible-contract',
    'AMD Radeon Cloud Token Factory serves a platform-chosen open-model catalog on Radeon GPUs through an OpenAI-compatible /v1 surface, with one rc- key for every model and an authenticated /v1/models catalog that owns the model list and limits. Documented but not live-verified by this adapter: no AMD account was used, so account entitlement, per-model tool calling and vision, and the daily spend cap are not claimed. Token Factory is offered on the China site only, and AMD changes the catalog without notice.',
  ),
  runcrate: preview(
    ['chat', 'gateway'],
    'openai-compatible-contract',
    'Runcrate serves open and frontier models through an OpenAI-compatible /v1 surface on an rc_live_ key, and also speaks the Anthropic Messages and OpenAI Responses shapes. Koryphaios uses Chat Completions. Live-verified with a real key: the authenticated /v1/models catalog answers 200 with 121 rows, 74 of them chat models carrying real context_length, max_output_length, input/output modalities, supported_features and per-token USD pricing, which this adapter consumes instead of a model table; image, video, speech and embedding rows are excluded from the picker. On free-tier models, chat, SSE streaming with stream_options.include_usage (usage.cost 0), reasoning_content deltas and tool calls (finish_reason tool_calls) all work. Per-model availability is not guaranteed: gpt-oss-120b answered 503 {"error":"overloaded"} and zai-org/GLM-5.3-Flash returned HTTP 200 with no choices or usage during verification. The free allowance itself is account state the API does not expose, and the catalog publishes no reasoning-effort ladder, so neither is claimed.',
  ),
  hydralabs: preview(
    ['chat', 'gateway'],
    'openai-compatible-contract',
    'HydraLabs serves frontier and open-weight models through an OpenAI-compatible Chat Completions API at https://inference.hydralabs.ai/v1 on one workspace key. The authenticated GET /v1/models catalog supplies real context and output limits, input/output modalities, protocols and published reasoning metadata; image-only rows are excluded from the chat picker. Chat Completions requires a fresh Idempotency-Key UUID per inference request, and the adapter adds one for every request. Reasoning effort is sent as reasoning_effort, with the documented standard-client aliases mapped to native levels when the catalog names them. Browsing the public docs verified the endpoint contracts; no live HydraLabs key was available here, so account entitlement, per-model access and a completion were not live-attested. No key-based balance endpoint is documented, so workspace credits remain dashboard-only and are never invented.',
  ),
  tokenharbor: compatible(
    ['chat', 'gateway'],
    'openai-compatible-contract',
    "Live-verified against tokenharbor.ai/v1 with a real thk_live_ key: the 84-model catalog reports context limits, per-1M USD prices and reasoning_effort ladders, and chat, SSE streaming, reasoning_content, tool calls and the Anthropic /v1/messages shape all work, including :free ids. The free-tier allowance is read from the gateway's own X-TH-* response headers; there is no key-based wallet-balance endpoint, so paid wallet balances are dashboard-only and never invented.",
  ),
  inferhub: preview(
    ['chat', 'gateway'],
    'openai-compatible-contract',
    "InferHub serves open and frontier models through an OpenAI-compatible Chat Completions API at https://api.inferhub.sh/v1 on one ih_ key; the same host also exposes Anthropic, Gemini, Ollama and pooled /p/… surfaces. The public GET /v1/models catalog lists the whole fleet (bare failover aliases, platform/model pins, @tier suffixes and inferhub/auto) and carries only id, owner and tier; real context windows and reasoning ladders are filled from the upstream labs' models.dev entries where they exist, and no prices are published or invented. Media, speech and embedding rows are excluded from the chat picker. The endpoint contract and catalog were verified live; no live InferHub key was available here, so authenticated chat, streaming, reasoning and account limits were not live-attested.",
  ),
  orcarouter: preview(
    ['chat', 'gateway'],
    'openai-compatible-contract',
    'OrcaRouter is a zero-markup OpenAI-compatible gateway at https://api.orcarouter.ai/v1 on one sk-orca- key. Live reads of its public GET /v1/models on 2026-12-17 returned 216 rows: 164 Chat Completions models plus the built-in free/pod/fusion routers. Chat rows carry context/output limits, input/output modalities, supported_parameters, endpoint capabilities and USD per-token prices (including cache read and optional tier tables); image, video, speech, embedding and system-one rows and the internal codex-auto-review row are excluded from the chat picker. The public GET /api/pricing catalog supplements thin rows such as the rotating -free models fill-only. Free ids end in -free (pricing.request 0) and are labelled Free. A unified reasoning_effort control (low/medium/high, with minimal/max on some models) is exposed for rows whose parameters include a reasoning control, with models.dev supplying a more precise lab ladder when available. X-OrcaRouter-Include-Cost returns usage.cost_usd per turn, and GET /v1/tools/balance supplies workspace spendable/wallet balances. No live OrcaRouter key was available here, so authenticated chat, streaming, reasoning, tool calls and balance reads were not live-attested.',
    '2026.04',
  ),
  bob: preview(
    ['chat', 'gateway'],
    'openai-compatible-contract',
    'IBM Bob exposes a LiteLLM-style OpenAI-compatible Chat Completions API at https://api.us-east.bob.ibm.com/inference/v1. API keys authenticate with Authorization: Apikey; a General key also needs a team ID (BOB_TEAM_ID or x-team-id), while an Inference key works alone. The authenticated GET /model/info catalog owns the exposed model list and its context/output limits, vision flags and per-token prices; hidden rows are excluded. The catalog publishes no reasoning flags, so the premium route gets the observed low/medium/high reasoning_effort ladder and other routes use catalog flags only. Bobcoins are $0.50 each; where the catalog publishes no price, the measured per-route rates apply (premium/fast/explorer and other routes: 2, 0.8333 and free for gpt-oss-20b Bobcoins per million tokens). Bob rejects OpenAI-only fields such as store, prompt_cache_key and tools[].function.strict, and expects max_tokens. The public docs, endpoint and catalog shape were verified, but no live IBM Bob API key was available here, so account entitlement, live streaming and actual per-turn billing were not live-attested. No API-key balance endpoint is published (the profile endpoint is SSO-only), so balances remain dashboard-only and are never invented.',
    '2.1.0',
  ),
  apinex: compatible(['chat', 'gateway'], 'openai-compatible-contract'),
  gwarden: compatible(['chat', 'gateway'], 'openai-compatible-contract'),
  respan: compatible(['chat', 'gateway'], 'openai-compatible-contract'),
  groq: compatible(['chat'], 'openai-compatible-contract'),
  digitalocean: compatible(['chat'], 'openai-compatible-contract'),
  commandcode: compatible(['chat', 'gateway'], 'openai-compatible-contract'),
  copilot: compatible(['chat'], 'provider-specific-contract'),
  azure: compatible(['chat'], 'provider-specific-contract'),
  azurecognitive: compatible(['chat'], 'provider-specific-contract'),
  bedrock: compatible(['chat'], 'provider-specific-contract'),
  vertexai: compatible(['chat'], 'provider-specific-contract'),
  sapai: compatible(['chat'], 'provider-specific-contract'),
  'github-models': compatible(['chat'], 'provider-specific-contract'),
  local: compatible(['chat', 'local-runtime'], 'openai-compatible-contract'),
  ollama: compatible(['chat', 'local-runtime'], 'provider-specific-contract'),
  lmstudio: compatible(['chat', 'local-runtime'], 'openai-compatible-contract'),
  llamacpp: compatible(['chat', 'local-runtime'], 'openai-compatible-contract'),
  kimicode: compatible(['chat', 'coding-agent'], 'provider-specific-contract'),
  opencodego: compatible(['chat', 'gateway'], 'provider-specific-contract'),
  notion: compatible(['chat'], 'provider-specific-contract'),

  claude: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    'Claude Code is a moving external CLI. Koryphaios verifies the installed CLI at runtime; release certification requires a live cross-platform harness matrix.',
  ),
  codex: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    'Codex CLI behavior depends on the installed CLI and account. Runtime verification is required.',
  ),
  'codex-auth': preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    'The managed Codex app-server route is version-sensitive and remains Preview until its packaged live matrix passes.',
  ),
  cline: preview(
    ['chat', 'gateway'],
    'openai-compatible-contract',
    'Cline\u2019s hosted API is an OpenAI-compatible Chat Completions surface reached directly with a Cline API key (no CLI subprocess). Model ids, context windows, output limits, pricing, input modalities and supported parameters are read from Cline\u2019s live catalog; per-model reasoning ladders come from Cline\u2019s published catalog because the API reports only whether reasoning is accepted, never which values are legal. Live-verified against api.cline.bot: streaming content, tool calling, `delta.reasoning` (OpenRouter shape) alongside `delta.reasoning_content`, and usage that arrives on the same chunk as finish_reason with `completion_tokens_details.reasoning_tokens`. Only zero-priced models were executed, because the verification key had no credit, so a paid-model turn is not yet attested.',
  ),
  cursor: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    'Cursor Agent is an external versioned CLI and requires runtime compatibility verification.',
  ),
  devin: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    'Devin CLI execution and trajectory export depend on the installed upstream version.',
  ),
  grok: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    'Grok Build is an external CLI harness and remains version-sensitive.',
  ),
  codebuddy: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "CodeBuddy is an external versioned CLI harness (a Claude Code fork). Model catalogs come from the installed CLI's own product*.json and runtime verification of the real login is still required. The Upstream international endpoint (www.codebuddy.ai) is currently unreachable, so the CLI must be pointed at the reachable endpoint before login.",
  ),
  'workbuddy-desktop': preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "WorkBuddy Desktop runs the installed WorkBuddy AI app's own host runtime (bundled CLI in --serve mode, ACP over HTTP SSE). It is a separate product from the standalone CodeBuddy CLI and carries the desktop app's limits and login context. The model catalog is read from the app bundle's product.json; the app must be installed for the provider to be available.",
  ),
  'freecode-desktop': preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    'Freecode Desktop drives the installed Freecode desktop app headless via its bundled zero-Electron runtime.mjs and OpenCode v2 engine (no desktop window needed), falling back to a standalone CLI install when the desktop app is absent. Exposes funded model catalog, flat 200k/32k limits, and live /usage quota telemetry; funded models currently have no upstream reasoning-effort selector.',
  ),
  'deepai-code': preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    'DeepAI Code drives the installed DeepAI Code desktop app and its CLI shim headless, reading the model catalog from the app-owned caches/deepai.json cache (37-model catalog: free 0-theos models plus paid models). Zero credential copying: sign in once inside the DeepAI Code app and Koryphaios reuses that session; no token is ever read, copied, or requested.',
  ),
  capy: preview(
    ['chat', 'coding-agent'],
    'openai-compatible-contract',
    'Capy is an inference-only API integration: Koryphaios runs the agent loop locally and uses a user-minted capy_… API key (Capy → Settings → API) only for model inference at https://api.capy.ai/api/v1 — it does not create Capy cloud threads or machines. The free "-ads" models are web/desktop-only and are refused by Capy\'s API, so they are excluded from the catalog. Capy\'s API publishes no per-token prices, so no price is guessed; the two verified baseline prices come from Capy\'s published model pricing.',
  ),
  antigravity: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    'Antigravity is a moving CLI integration and requires a live installed-version check. ' +
      'Tool authority is enforced through the agy permission engine (settings.json permissions + toolPermission): ' +
      'native shell, writes, and web are denied, and host effects are reachable only through the authenticated ' +
      "kory__ MCP bridge. Note that agy ignores --mode in headless runs, so no CLI flag carries Koryphaios' " +
      'permission mode.',
  ),

  gitlab: preview(
    ['chat'],
    'provider-specific-contract',
    'Sends the real Duo chat request shape (POST /api/v4/chat/completions, `{ content, additional_context }`, PAT Bearer) and parses the single bare-string answer. Access is instance-gated — gitlab.com restricts this endpoint to GitLab team members and self-managed needs access_rest_chat — so credential scope, flag state, and Duo entitlement are only proven by a live request.',
    'access_rest_chat contract as of 2026-09-27',
  ),
  freebuff: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    'Runs the real Freebuff 0.2.16 OpenTUI through a private tmux PTY with mandatory Linux bubblewrap (native or Docker/Colima). Connect prepares the pinned runtime automatically and loads available account models with provider-reported capabilities. Authoritative project actions use the authenticated Kory MCP bridge. Billing reports account-attributed input usage and live Freebuck balances.',
    '0.2.16',
  ),
  omnirush: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    'Omnirush is a moving external CLI. Koryphaios reads its structured live model catalog and thinking controls at runtime, then routes host actions through the session-scoped Kory MCP bridge.',
  ),
  opencode: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "OpenCode is a moving external CLI (ACP v1). Koryphaios reads its authenticated live model catalog (`opencode api model.list`) at runtime for real model ids, context windows, output limits, and reasoning-effort ladders, then routes host actions through the session-scoped Kory MCP bridge passed per ACP session. Native tool permissions stay with the user's OpenCode configuration; anything that asks is vetoed by Koryphaios.",
  ),
  kiro: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Kiro CLI (Amazon) runs over ACP v1 (`kiro-cli acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  junie: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "JetBrains Junie runs over ACP v1 (`junie --acp=true`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  factory: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Factory Droid runs over ACP v1 (`droid exec --output-format acp-daemon`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  goose: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Block Goose runs over ACP v1 (`goose acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  cortexcode: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Snowflake Cortex Code runs over ACP v1 (`cortex acp serve`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  amp: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Sourcegraph Amp runs over ACP v1 (`amp-acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  auggie: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Augment Code Auggie CLI runs over ACP v1 (`auggie --acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  autohand: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Autohand Code runs over ACP v1 (`autohand --acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  corust: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Corust Agent runs over ACP v1 (`corust-agent-acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  'crow-cli': preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "crow-cli runs over ACP v1 (`crow-cli acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  deepagents: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "LangChain DeepAgents runs over ACP v1 (`deepagents-acp` / `npx deepagents-acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  dimcode: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "DimCode runs over ACP v1 (`dimcode acp` / `npx dimcode acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  dirac: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Dirac runs over ACP v1 (`dirac-cli --acp` / `npx dirac-cli --acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  'fast-agent': preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "fast-agent runs over ACP v1 (`fast-agent-acp -x` / `uvx fast-agent-acp -x`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  harn: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Harn runs over ACP v1 (`harn serve acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  kimchi: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Kimchi runs over ACP v1 (`kimchi --mode acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  'minion-code': preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Minion Code runs over ACP v1 (`minion-code acp` / `uvx minion-code acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  'muse-code': preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Meta Muse Code runs over ACP v1 (`muse acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  nova: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Compass AI Nova runs over ACP v1 (`nova acp` / `npx @compass-ai/nova acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  'pi-acp': preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "pi ACP runs over ACP v1 (`pi-acp` / `npx pi-acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  poolside: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Poolside runs over ACP v1 (`pool acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  sigit: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "siGit Code runs over ACP v1 (`sigit` / `npx @smbcloud/sigit`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  stakpak: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "Stakpak runs over ACP v1 (`stakpak acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  vtcode: preview(
    ['chat', 'coding-agent'],
    'cli-contract',
    "VT Code runs over ACP v1 (`vtcode acp`). Host actions flow through Koryphaios's session-scoped MCP bridge while native mutating tools are vetoed fail-closed.",
  ),
  codebuff: preview(
    ['chat', 'coding-agent'],
    'provider-specific-contract',
    'Uses the official @codebuff/sdk with a user-owned Codebuff API key and the documented codebuff/base@0.0.16 agent. Supported filesystem and command tools are overridden through Kory ToolRegistry; SDK-local artifacts stay disposable and live account verification is still required.',
    '@codebuff/sdk 0.10.7',
  ),
  hoplite: unavailable(
    ['async-agent'],
    'Hoplite runs tasks in Hoplite cloud sandboxes or on a local Codex/Claude agent and opens PRs; live delegation requires an approval-capable remote workflow that is not safely implemented in this release.',
  ),
  replicate: capabilityAdapter(
    ['image', 'video', 'audio', 'embedding'],
    'Replicate runs model predictions through its own asynchronous predictions API. Image, video, audio, and embedding models are available through the dedicated capability routes; Replicate exposes no chat-completions contract, so it never appears in the chat provider picker.',
  ),
  modal: unavailable(['async-agent'], 'Modal requires a dedicated non-chat capability adapter.'),
  luma: capabilityAdapter(
    ['video', 'image'],
    'Luma Dream Machine generates video and image through an asynchronous generation API whose jobs are polled until completed or failed. It is available in the Video and Image studios and never as a chat provider.',
  ),
  fal: unavailable(['image'], 'Fal requires a dedicated media capability adapter.'),
  elevenlabs: unavailable(['audio'], 'ElevenLabs belongs in the dedicated audio capability route.'),
  deepgram: preview(
    ['audio'],
    'provider-specific-contract',
    'Deepgram prerecorded transcription is available through the dedicated voice route.',
  ),
  gladia: unavailable(['audio'], 'Gladia belongs in the dedicated transcription route.'),
  assemblyai: preview(
    ['audio'],
    'provider-specific-contract',
    'AssemblyAI upload and asynchronous transcription are available through the dedicated voice route.',
  ),
  lmnt: capabilityAdapter(
    ['audio'],
    'LMNT speech synthesis is available through the dedicated voice route using its own X-API-Key contract and native voice catalog. LMNT publishes no chat-completions endpoint.',
  ),
  voyageai: capabilityAdapter(
    ['embedding', 'rerank'],
    'Voyage AI embeddings and rerankers back semantic retrieval and can be selected as the semantic-memory embedding provider. Voyage publishes no chat, image, or video endpoint.',
  ),
  mixedbread: unavailable(['embedding'], 'Mixedbread belongs in the dedicated embeddings route.'),
  mem0: capabilityAdapter(
    ['memory'],
    'Mem0 adds, searches, and deletes managed long-term memories through its platform memory API. It is an optional external memory store alongside local memory, not a chat provider.',
  ),
  letta: capabilityAdapter(
    ['memory'],
    'Letta memory blocks and archival passages are available as an external stateful memory store. It is an optional memory backend alongside local memory, not a chat provider.',
  ),
  blackforestlabs: unavailable(
    ['image'],
    'Black Forest Labs belongs in the dedicated image route.',
  ),
  klingai: capabilityAdapter(
    ['video', 'image'],
    'Kling AI text-to-video and image-to-video tasks are submitted to its asynchronous task API and polled to completion. It is available in the Video and Image studios and never as a chat provider.',
  ),
  prodia: capabilityAdapter(
    ['image', 'video'],
    'Prodia inference jobs are submitted through the unified job endpoint and polled to completion. It is available in the Image and Video studios and never as a chat provider.',
  ),
};

const FALLBACK_SUPPORT: ProviderSupportRecord = Object.freeze({
  tier: 'preview',
  capabilities: ['chat'] as ProviderCapabilityKind[],
  evidence: 'openai-compatible-contract',
  note: 'This provider has no explicit Koryphaios release-support record. Catalog presence alone is not a compatibility promise; verify the endpoint locally before use.',
});

export function providerSupport(name: ProviderName | string): ProviderSupportRecord {
  return PROVIDER_SUPPORT[String(name)] ?? FALLBACK_SUPPORT;
}

export function isProviderCertified(name: ProviderName | string): boolean {
  return providerSupport(name).tier === 'certified';
}

export function isProviderRunnableByTier(name: ProviderName | string): boolean {
  return providerSupport(name).tier !== 'unavailable';
}

/**
 * True when the provider is reached through a dedicated non-chat capability
 * adapter rather than the chat provider path. These providers verify and
 * configure normally; they are simply absent from the chat picker.
 */
export function isProviderCapabilityOnly(name: ProviderName | string): boolean {
  return providerSupport(name).evidence === 'capability-adapter-contract';
}

/**
 * Capability kinds reachable through a dedicated adapter. Returns an empty list
 * for chat providers so callers can distinguish "no dedicated adapter" from
 * "adapter exists but exposes none of the requested capabilities".
 */
export function providerCapabilityKinds(name: ProviderName | string): ProviderCapabilityKind[] {
  const record = providerSupport(name);
  return record.evidence === 'capability-adapter-contract' ? record.capabilities : [];
}

/** Every provider that can serve at least one capability outside the chat path. */
export function capabilityAdapterProviders(): string[] {
  return Object.keys(PROVIDER_SUPPORT).filter((name) => isProviderCapabilityOnly(name));
}
