/**
 * Provider construction and config-building seam of the ProviderRegistry.
 *
 * This module owns the provider factory map (name → adapter constructor), the
 * OpenAI-compatible local-server specialization, the persisted-config →
 * runtime-config builder (`buildProviderConfig`), adapter instantiation
 * (`createProviderInstance`), env-credential detection, and the boot-time
 * initialization sweep (`initializeProviderRegistry`).
 *
 * Everything here is free of registry instance state: callers pass the maps
 * and callbacks they need through the small host interfaces, so the registry
 * stays the owner of record while the construction rules live in one place.
 */

import type { KoryphaiosConfig, ProviderConfig, ProviderName } from '@koryphaios/shared';
import { providerLog } from '../logger';
import { AnthropicProvider } from './anthropic';
import {
  OpenAIProvider,
  GroqProvider,
  OpenRouterProvider,
  UnoRouterProvider,
  ExperientialLabsProvider,
  RespanProvider,
  XAIProvider,
  AzureProvider,
} from './openai';
import { OpenCodeGoProvider } from './opencodego';
import { GoogleProvider } from './google';
import { CopilotProvider } from './copilot';
import { CodexCliProvider } from './codex-cli';
import { CodexAuthProvider } from './codex-auth';
import { ClaudeCodeProvider } from './claude-code';
import { GrokBuildProvider } from './grok-build';
import { CodeBuddyProvider } from './codebuddy';
import { WorkBuddyDesktopProvider } from './workbuddy-desktop';
import { DeepAiCodeProvider } from './deepai-code';
import { CapyProvider } from './capy';
import { FreebuffProvider } from './freebuff-cli';
import { OmnirushCliProvider } from './omnirush-cli';
import { OpenCodeCliProvider } from './opencode-cli';
import { CodebuffProvider } from './codebuff';
import { AntigravityProvider } from './antigravity';
import { CursorProvider } from './cursor';
import { QoderCliProvider } from './qoder-cli';
import { HermesCliProvider } from './hermes-cli';
import {
  BUILTIN_ACP_CLI_SPECS,
  BuiltinAcpCliProvider,
} from './acp/builtin-cli-provider';
import { DevinProvider } from './devin';
import { ClineProvider } from './cline';
import { HundredMillionSeekProvider } from './hundredmillionseek';
import { NumesProvider } from './numes';
import { CoarenaProvider } from './coarena';
import { CrowLLMProvider } from './crowllm';
import { RadeonProvider } from './radeon';
import { RuncrateProvider } from './runcrate';
import { InfronProvider } from './infron';
import { HydraLabsProvider } from './hydralabs';
import { InferHubProvider } from './inferhub';
import { OrcaRouterProvider } from './orcarouter';
import { BobProvider } from './bob';
import { TokenHarborProvider } from './tokenharbor';
import { CCodeProvider } from './ccode';
import { KiloCodeProvider } from './kilo-cli';
import { CommandCodeProvider } from './command-code';
import { HopliteProvider } from './hoplite';
import { BedrockProvider } from './bedrock';
import { GitLabProvider } from './gitlab';
import { SapAiProvider } from './sapai';
import { GitHubModelsProvider } from './github-models';
import { NotionProvider } from './notion';
import { OllamaProvider } from './ollama';
import { CustomProvider } from './custom';
import { KimiCodeProvider } from './kimicode';
import { AcpAgentProvider } from './acp/provider';
import { isAcpProviderName, type AcpAgentDefinition } from './acp/agent-definitions';
import {
  acpStoreRoot,
  loadAcpAgentDefinitions,
  loadAcpProbeVerdicts,
  type AcpProbeVerdict,
} from './acp/agent-store';
import { cliAutoEnableCreds } from './cli-detection';
import { envVarMaterial } from './provider-autodetect';
import { UNSUPPORTED_CHAT_PROVIDER_NAMES, unavailableProviderReason } from './provider-taxonomy';
import { restoreVerificationRecord } from './provider-verification';
import { safeProviderDiagnostic } from './provider-diagnostics';
import {
  ENV_URL_MAP,
  LLAMACPP_DEFAULT,
  LMSTUDIO_DEFAULT,
  PROVIDER_AUTH_MODE,
  providerDefaultBaseUrl,
} from './constants';
import type { Provider } from './types';
import type { ProviderVerificationRecord } from './provider-registry-types';

/** The narrow slice of registry state the initialization sweep needs. */
export interface ProviderInitHost {
  /** The whole app config; only `.providers` is read. */
  config?: KoryphaiosConfig;
  providerConfigs: Map<ProviderName, ProviderConfig>;
  providers: Map<ProviderName, Provider>;
  customProviderIds: Set<ProviderName>;
  verificationRecords: Map<ProviderName, ProviderVerificationRecord>;
  createProvider(name: ProviderName, config: ProviderConfig): Provider | null;
  registerAcpAgentProvider(def: AcpAgentDefinition, verdict?: AcpProbeVerdict): void;
  logProviderStatus(): void;
}

// ─── Provider factory registry ──────────────────────────────────────────────
// Each built-in provider registers a factory here instead of being dispatched
// from a central `switch (name)`. Adding a provider is now a single entry in
// this map, not an edit to a switch in createProvider() AND a second switch in
// the auth route. A factory returns null when the config lacks what the
// provider needs (e.g. no API key / base URL), matching the prior switch's
// per-case null returns.
type ProviderFactory = (config: ProviderConfig) => Provider | null;

const PROVIDER_FACTORIES: Partial<Record<ProviderName, ProviderFactory>> = {
  anthropic: (c) => new AnthropicProvider(c),
  // Claude Code subscription — runs the official `claude` CLI harness (no direct API calls).
  claude: (c) => new ClaudeCodeProvider(c),
  openai: (c) => new OpenAIProvider(c),
  // Direct Google Gemini API only. It never consumes CLI OAuth, ADC, or any
  // other Google provider's credentials.
  google: (c) => (c.apiKey ? new GoogleProvider(c) : null),
  // Google AI Studio — Gemini API key only (no gcloud OAuth).
  aistudio: (c) => (c.apiKey ? new GoogleProvider({ ...c, name: 'aistudio' }) : null),
  copilot: (c) => new CopilotProvider(c),
  codex: (c) => new CodexCliProvider(c),
  'codex-auth': (c) => new CodexAuthProvider(c),
  // Grok Build subscription — runs the official `grok` CLI harness (no direct API calls).
  grok: (c) => new GrokBuildProvider(c),
  // CodeBuddy subscription — runs the official `codebuddy` CLI harness.
  codebuddy: (c) => new CodeBuddyProvider(c),
  // WorkBuddy AI desktop app — runs the app's own host runtime (bundled CLI
  // in --serve mode inside the installed app), not the standalone CLI.
  'workbuddy-desktop': (c) => new WorkBuddyDesktopProvider(c),
  // DeepAI Code desktop app — installed app + CLI shim, app-owned sign-in.
  'deepai-code': (c) => new DeepAiCodeProvider(c),
  // Capy inference API — local agent loop, user-minted capy_… API key pays only for inference.
  capy: (c) => new CapyProvider(c),
  // Antigravity subscription — runs the official `agy` CLI harness (no direct API calls).
  antigravity: (c) => new AntigravityProvider(c),
  // Cursor subscription — runs the official `cursor-agent` CLI harness (no API key).
  cursor: (c) => new CursorProvider(c),
  // Qoder subscription — runs the official `qodercli` harness in headless
  // stream-json mode (PAT or local /login session, no generic API key).
  qoder: (c) => new QoderCliProvider(c),
  // Hermes Agent — runs Nous Research's `hermes` harness in stream-json mode.
  hermes: (c) => new HermesCliProvider(c),
  // Promoted ACP-native CLI coding agents (shared ACP v1 harness).
  ...Object.fromEntries(
    BUILTIN_ACP_CLI_SPECS.map((spec) => [
      spec.provider,
      (c: ProviderConfig) => new BuiltinAcpCliProvider(c, spec),
    ]),
  ),
  // Devin subscription — runs Cognition's official `devin` CLI harness (no API key).
  devin: (c) => new DevinProvider(c),
  // Cline's hosted API — OpenAI-compatible Chat Completions on one API key.
  cline: (c) => (c.apiKey || c.authToken ? new ClineProvider(c) : null),
  // 100MillionSeek — OpenAI-compatible host; catalog owns limits and quota labels.
  hundredmillionseek: (c) => (c.apiKey || c.authToken ? new HundredMillionSeekProvider(c) : null),
  // Numes — OpenRouter-shaped gateway; catalog owns pricing, limits and efforts.
  numes: (c) => (c.apiKey || c.authToken ? new NumesProvider(c) : null),
  // Coarena — OpenAI-compatible Model API; public catalog, key-based usage.
  coarena: (c) => (c.apiKey || c.authToken ? new CoarenaProvider(c) : null),
  // CrowLLM — OpenAI-compatible gateway; public catalog, exact ids and variants.
  crowllm: (c) => (c.apiKey || c.authToken ? new CrowLLMProvider(c) : null),
  // AMD Radeon Cloud Token Factory — OpenAI-compatible; one rc-… key covers
  // every model and the authenticated /v1/models catalog owns the list.
  radeon: (c) => (c.apiKey || c.authToken ? new RadeonProvider(c) : null),
  // Runcrate — OpenAI-compatible inference; its public catalog owns the model
  // list, limits, modalities and USD prices.
  runcrate: (c) => (c.apiKey || c.authToken ? new RuncrateProvider(c) : null),
  // Infron — OpenAI-compatible gateway; its catalog owns limits, tiers and prices.
  infron: (c) => (c.apiKey || c.authToken ? new InfronProvider(c) : null),
  // HydraLabs — OpenAI-compatible gateway; its catalog owns limits,
  // modalities and reasoning metadata.
  hydralabs: (c) => (c.apiKey || c.authToken ? new HydraLabsProvider(c) : null),
  // InferHub — OpenAI-compatible multi-model gateway; its public catalog owns
  // the fleet list and the labs' metadata fills limits and reasoning ladders.
  inferhub: (c) => (c.apiKey || c.authToken ? new InferHubProvider(c) : null),
  // OrcaRouter — zero-markup OpenAI-compatible gateway; its public catalog
  // owns limits, modalities, supported parameters and USD prices.
  orcarouter: (c) => (c.apiKey || c.authToken ? new OrcaRouterProvider(c) : null),
  // IBM Bob — OpenAI-compatible inference API; /model/info owns the exposed
  // model catalog, limits and pricing.
  bob: (c) => (c.apiKey || c.authToken ? new BobProvider(c) : null),
  // Token Harbor — OpenAI-compatible gateway; its catalog owns USD prices,
  // context limits and the reasoning_effort ladder.
  tokenharbor: (c) => (c.apiKey || c.authToken ? new TokenHarborProvider(c) : null),
  // CCode — OpenAI-compatible gateway; its authenticated catalog owns the
  // plan-entitled model list, prices, limits, capabilities and effort ladders.
  ccode: (c) => (c.apiKey || c.authToken ? new CCodeProvider(c) : null),
  // Freebuff — real TUI driven through a sandboxed tmux PTY + Kory MCP.
  freebuff: (c) => new FreebuffProvider(c),
  // Omnirush — official local CLI harness; the CLI owns auth and model metadata.
  omnirush: (c) => new OmnirushCliProvider(c),
  // OpenCode — official `opencode` CLI driven over ACP; the CLI owns auth, the
  // live model catalog (with real context limits), and streaming.
  opencode: (c) => new OpenCodeCliProvider(c),
  codebuff: (c) => (c.apiKey ? new CodebuffProvider(c) : null),
  // Kilo Code AI Gateway — OpenAI-compatible, API key auth.
  // Notion Agent APIs — PAT auth, Custom Agents are the models.
  notion: (c) => (c.apiKey ? new NotionProvider(c) : null),
  kilocode: (c) => new KiloCodeProvider(c),
  // Command Code Provider API — OpenAI and Anthropic formats on one key.
  commandcode: (c) => new CommandCodeProvider(c),
  // Hoplite — cloud async agent whose organization key is verifiable today;
  // live delegation is not wired, so the adapter stays inert without a key.
  hoplite: (c) => (c.apiKey ? new HopliteProvider(c) : null),
  kimicode: (c) => new KimiCodeProvider(c),
  openrouter: (c) => new OpenRouterProvider(c),
  // UnoRouter — open-source OpenAI-compatible gateway (Bearer auth, /v1/models).
  unorouter: (c) => new UnoRouterProvider(c),
  // Experiential Labs — open-source AI gateway (Bearer auth, /v1/models).
  experientiallabs: (c) => new ExperientialLabsProvider(c),
  respan: (c) => (c.apiKey || c.authToken ? new RespanProvider(c) : null),
  // OpenCode Go is dual-protocol — OpenCodeGoProvider dispatches per-model.
  opencodego: (c) => new OpenCodeGoProvider(c),
  groq: (c) => new GroqProvider(c),
  xai: (c) => new XAIProvider(c),
  azure: (c) => new AzureProvider(c),
  // Azure Cognitive Services uses the same Azure OpenAI wire contract (api-key
  // header + /openai/deployments/{deployment}?api-version), just a different host.
  azurecognitive: (c) => (c.baseUrl ? new AzureProvider(c, 'azurecognitive') : null),
  // Claude on Amazon Bedrock — SigV4-signed via the official AnthropicBedrock client.
  bedrock: (c) => new BedrockProvider(c),
  // GitHub Models has a distinct catalog host; its dedicated adapter keeps
  // discovery separate from the OpenAI-compatible inference surface.
  'github-models': (c) => new GitHubModelsProvider(c),
  // GitLab Duo speaks POST /api/v4/chat/completions with a GitLab body and a
  // bare-string answer, so it keeps its own adapter instead of the family path.
  gitlab: (c) => (c.apiKey || c.authToken ? new GitLabProvider(c) : null),
  // SAP AI Core — OAuth (service key) + /v2/inference/deployments/{id} + AI-Resource-Group.
  sapai: (c) => (c.apiKey || c.authToken ? new SapAiProvider(c) : null),
  // Requires explicit API key — never auto-enable from GCP environment variables.
  vertexai: (c) =>
    c.disabled || !c.apiKey ? null : new GoogleProvider({ ...c, name: 'vertexai' }),
  local: (c) => openaiCompatLocal('local', c),
  ollama: (c) => openaiCompatLocal('ollama', c),
  llamacpp: (c) => openaiCompatLocal('llamacpp', c),
  lmstudio: (c) => openaiCompatLocal('lmstudio', c),
};

/** Shared factory for the OpenAI-compatible local providers (local/ollama/llamacpp/lmstudio). */
function openaiCompatLocal(name: ProviderName, config: ProviderConfig): Provider | null {
  const defaultBase =
    name === 'llamacpp' ? LLAMACPP_DEFAULT : name === 'lmstudio' ? LMSTUDIO_DEFAULT : undefined;
  const configuredBase = config.baseUrl ?? defaultBase;
  if (configuredBase) {
    // Ollama, LM Studio, and llama.cpp expose OpenAI-compatible inference at
    // /v1 even when their native discovery/health endpoint lives at the host
    // root. Keep those control-plane URLs separate from the chat base.
    const inferenceBase =
      name === 'ollama' || name === 'lmstudio' || name === 'llamacpp'
        ? `${configuredBase.replace(/\/v1\/?$/, '').replace(/\/+$/, '')}/v1`
        : configuredBase;
    return new OpenAICompatibleLocalProvider(config, name, inferenceBase);
  }
  return null;
}

/** Local OpenAI-compatible servers are endpoint-authenticated, not API-key-authenticated. */
class OpenAICompatibleLocalProvider extends OpenAIProvider {
  protected override supportsScopedImageMetadataTransport(): boolean {
    return this.constructor === OpenAICompatibleLocalProvider &&
      (this.name === 'local' || this.name === 'lmstudio' || this.name === 'llamacpp');
  }

  override isAvailable(): boolean {
    return !this.config.disabled && !!this.config.baseUrl?.trim();
  }
}

// ─── Boot-time initialization ─────────────────────────────────────────

export function initializeProviderRegistry(host: ProviderInitHost): void {
  for (const name of Object.keys(PROVIDER_AUTH_MODE) as ProviderName[]) {
    const providerConfig = buildProviderConfig(name, host.config?.providers?.[name]);
    host.providerConfigs.set(name, providerConfig);

    // A disabled provider is configuration metadata, not a runnable adapter.
    // Several CLI adapters discover accounts or launch model probes from their
    // constructor/listModels path, so constructing them here would bypass both
    // the user's Disconnect choice and KORY_DISABLE_CLI_AUTODETECT.
    if (providerConfig.disabled) continue;
    restoreVerificationRecord(host.verificationRecords, name, providerConfig);

    try {
      const provider = host.createProvider(name, providerConfig);
      if (provider) host.providers.set(name, provider);
    } catch (error) {
      providerLog.error(
        safeProviderDiagnostic(name, 'configuration', error),
        'Failed to initialize provider',
      );
    }
  }

  // Restore user-registered ACP agents from koryphaios.json (definitions) and
  // the probe verdict store. Agents are never enabled by detection alone: an
  // agent without an ok verdict stays listed but unavailable.
  try {
    const root = acpStoreRoot();
    const verdicts = loadAcpProbeVerdicts(root);
    for (const def of loadAcpAgentDefinitions(root)) {
      host.registerAcpAgentProvider(def, verdicts[def.id]);
    }
  } catch (error) {
    providerLog.error(
      { errorType: error instanceof Error ? error.name : typeof error },
      'Failed to restore ACP agent providers',
    );
  }

  // Restore user-defined custom providers persisted in the config.
  for (const [id, pc] of Object.entries(host.config?.providers ?? {})) {
    if (!pc?.custom || PROVIDER_AUTH_MODE[id as ProviderName]) continue;
    host.customProviderIds.add(id as ProviderName);
    const providerConfig = buildProviderConfig(id as ProviderName, host.config?.providers?.[id]);
    host.providerConfigs.set(id, providerConfig);
    if (providerConfig.disabled) continue;
    restoreVerificationRecord(host.verificationRecords, id as ProviderName, providerConfig);
    try {
      const provider = host.createProvider(id as ProviderName, providerConfig);
      if (provider) host.providers.set(id, provider);
    } catch (error) {
      providerLog.error(
        safeProviderDiagnostic(id, 'configuration', error),
        'Failed to initialize custom provider',
      );
    }
  }

  // Proactively warm only explicitly enabled adapters. Disabled adapters are
  // deliberately absent from the providers map, so startup cannot spawn a CLI or
  // contact an endpoint the user did not enable.
  for (const provider of host.providers.values()) {
    try {
      provider.listModels();
    } catch (error) {
      providerLog.debug(
        safeProviderDiagnostic(provider.name, 'configuration', error),
        'Startup model-list warm-up failed',
      );
    }
  }

  host.logProviderStatus();
}

/**
 * Auto-enable providers backed by an agent CLI the user already has installed +
 * logged in on this machine (Claude Code, Codex, Grok Build) — so they
 * "just work" with no manual Connect step. A logged-in CLI is clear user intent,
 * unlike a stray environment variable (which we still don't auto-auth). Returns the
 * credentials to inject, or null when there's nothing to auto-enable.
 * Opt out entirely with KORY_DISABLE_CLI_AUTODETECT=1.
 */
export function buildProviderConfig(
  name: ProviderName,
  userConfig: ProviderConfig | undefined,
): ProviderConfig {
  // Default to disabled so startup never "auto-auths" from environment variables.
  // Env/local connection material found on this machine is connected asynchronously by
  // autoDetectProviders, and only after that provider's real verification probe succeeds.
  // Explicit opt-in (via UI "Connect" or config) is otherwise required — EXCEPT for providers
  // backed by an agent CLI the user has installed + logged in, which we treat as intent and
  // auto-enable (Claude Code, Codex, Grok Build). Opt out with KORY_DISABLE_CLI_AUTODETECT=1.
  const defaultDisabled = true;
  // `disabled: true` alone is not user intent: koryphaios.json carries that
  // flag for every provider the user never configured, because a config sync
  // writes the whole runtime map. Only an explicit Disconnect sets
  // `disabledByUser`, so a default entry must not block CLI auto-enable —
  // that is what kept a logged-in Freebuff out of the model composer.
  const disabledByUser = userConfig?.disabledByUser === true;
  const autoCli = disabledByUser ? null : cliAutoEnableCreds(name);
  const hasStoredCredential = !!(
    userConfig?.apiKey?.trim() ||
    userConfig?.authToken?.trim() ||
    userConfig?.baseUrl?.trim() ||
    userConfig?.deployment?.trim() ||
    userConfig?.awsRegion?.trim() ||
    userConfig?.lastVerifiedAt
  );
  const isDisabled = disabledByUser
    ? true
    : userConfig?.disabled === true
      ? !autoCli // A detected CLI login outvotes only the default entry, never a Disconnect.
      : userConfig?.disabled === false
        ? false
        : !(hasStoredCredential || autoCli) && defaultDisabled;
  // Retired TokenRouter hosts (the dead .me domain and the wrong .io default
  // older versions may have persisted) count as "no explicit override" so the
  // canonical default applies. Explicit user URLs on live hosts still win.
  let normalizedUserBaseUrl = userConfig?.baseUrl?.replace(/\/+$/, '');
  const canonicalCustomBaseUrl =
    false && normalizedUserBaseUrl ? normalizedUserBaseUrl : (userConfig?.baseUrl ?? undefined);
  const userBaseUrl =
    name === 'tokenrouter' &&
    (normalizedUserBaseUrl === 'https://tokenrouter.me/v1' ||
      normalizedUserBaseUrl === 'https://api.tokenrouter.io/v1')
      ? undefined
      : canonicalCustomBaseUrl;

  const providerConfig: ProviderConfig = {
    name,
    apiKey:
      userConfig?.apiKey ??
      autoCli?.apiKey ??
      (isDisabled ? undefined : detectEnvKey(name)) ??
      undefined,
    authToken:
      userConfig?.authToken ??
      autoCli?.authToken ??
      (isDisabled ? undefined : detectEnvAuthToken(name)) ??
      undefined,
    // One canonical default reaches both runtime construction and the
    // synthetic request-shape suite. Explicit user/env URLs still win.
    baseUrl: userBaseUrl ?? detectEnvUrl(name) ?? providerDefaultBaseUrl(name) ?? undefined,
    deployment: userConfig?.deployment,
    awsRegion: userConfig?.awsRegion,
    awsSessionToken: userConfig?.awsSessionToken,
    selectedModels: userConfig?.selectedModels ?? [],
    hideModelSelector: userConfig?.hideModelSelector ?? false,
    contextWindow: userConfig?.contextWindow,
    lastVerifiedAt: userConfig?.lastVerifiedAt,
    lastVerificationScope: userConfig?.lastVerificationScope,
    lastVerificationState: userConfig?.lastVerificationState,
    disabled: isDisabled,
    ...(disabledByUser && { disabledByUser: true }),
    headers: userConfig?.headers,
    // Preserve custom-provider metadata so BYO providers survive restarts.
    ...(userConfig?.custom && {
      custom: true,
      kind: userConfig.kind,
      label: userConfig.label,
      models: userConfig.models,
      customIcon: userConfig.customIcon,
    }),
  };

  return providerConfig;
}

export function createProviderInstance(
  name: ProviderName,
  config: ProviderConfig,
  customProviderIds: ReadonlySet<ProviderName>,
): Provider | null {
  // Non-chat APIs never inherit OpenAI-compatible chat by URL coincidence.
  if (UNSUPPORTED_CHAT_PROVIDER_NAMES.has(name) || unavailableProviderReason(name)) return null;

  // User-registered ACP agents. The provider holds no endpoint; it spawns the
  // registered command per turn with the agent's own env secrets.
  if (isAcpProviderName(String(name))) {
    return config.acpAgent ? new AcpAgentProvider(config) : null;
  }

  // User-defined custom providers (OpenAI/Anthropic/Gemini-compatible BYO endpoints).
  if (config.custom || customProviderIds.has(name)) {
    return config.baseUrl ? new CustomProvider(config) : null;
  }
  // Built-in providers with an explicit factory.
  const factory = PROVIDER_FACTORIES[name];
  if (factory) return factory(config);

  // Unmapped names that still have a known OpenAI-compatible default base URL
  // (302ai, deepseek, mistral, cohere, perplexity, novita, …) get a generic
  // OpenAIProvider. This keeps BYO OpenAI-compatible endpoints working without
  // requiring a per-name factory entry.
  const defaultBase = providerDefaultBaseUrl(name);
  const effectiveBase = config.baseUrl?.trim() || defaultBase;
  if (effectiveBase && (config.apiKey || config.authToken)) {
    return new OpenAIProvider(config, name, effectiveBase);
  }
  if (name === 'sapai' && config.apiKey && config.baseUrl) {
    return new OpenAIProvider(config, 'sapai', config.baseUrl);
  }
  return null;
}

export function detectEnvKey(name: ProviderName): string | null {
  return envVarMaterial(name, 'apiKey')?.value ?? null;
}

export function detectEnvAuthToken(name: ProviderName): string | null {
  return envVarMaterial(name, 'authToken')?.value ?? null;
}

export function detectEnvUrl(name: ProviderName): string | null {
  const envVar = ENV_URL_MAP[name];
  if (envVar) return process.env[envVar] ?? null;
  return null;
}
