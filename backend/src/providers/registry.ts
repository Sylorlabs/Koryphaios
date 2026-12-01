// Clean Provider Registry - Only real providers with proper circuit breaker

import { createHash } from 'node:crypto';
import type {
  ModelDef,
  ProviderAuthMode,
  ProviderConfig,
  ProviderName,
  KoryphaiosConfig,
} from '@koryphaios/shared';

/** Filter each catalog entry's user-tunable `parameters` down to the keys the
 * provider's adapter actually forwards. A provider without a forwarding set
 * (CLI harnesses, inert adapters) gets everything stripped, so the composer
 * only ever sees settings that would reach the wire. */
export function gateModelParametersToForwarded(
  provider: Provider | undefined,
  models: ModelDef[],
): ModelDef[] {
  const forwarded = provider?.forwardedModelParameters?.();
  return models.map((model) => {
    if (!model.parameters?.length) return model;
    const filtered = forwarded ? model.parameters.filter((def) => forwarded.has(def.key)) : [];
    if (filtered.length === model.parameters.length) return model;
    const next = { ...model };
    if (filtered.length > 0) next.parameters = filtered;
    else delete next.parameters;
    return next;
  });
}

import { providerLog, serverLog } from '../logger';
import {
  buildAuthHeaders,
  getVerifyUrl,
  maskApiKey,
  withOpenRouterAttribution,
  GEMINI_V1BETA_BASE,
  GEMINI_V1_BASE,
  PROVIDER_BASE_URLS,
  safeEndpointUrl,
} from './api-endpoints';
import {
  isDefinitiveVerificationFailure,
  safeVerificationHttpError,
  verifyBearerGet,
  verifyCapabilityGet,
  verifyCCodeKey,
  verifyGitHubModelsCatalog,
  verifyHttp,
  verifyModelCatalog,
  verifyModelCatalogWithStatus,
  verifyVertexExpressKey,
} from './verification-probes';
import type {
  CircuitState,
  ProviderConnectionState,
  ProviderRefreshResult,
  ProviderVerificationRecord,
  ProviderVerificationResult,
  ProviderVerificationScope,
} from './provider-registry-types';
export type { ProviderRefreshResult } from './provider-registry-types';
import {
  restoreVerificationRecord,
  verificationScopeFor,
  verifyProviderConnection,
  type ProviderVerificationHost,
} from './provider-verification';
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
import { imageAttachmentTransportError } from './attachment-admission';
import { mediaInputAdmissionError } from './media-input';
import { CopilotProvider, exchangeGitHubTokenForCopilotAsync } from './copilot';
import {
  CodexCliProvider,
  codexTransientExhaustedMessage,
  isCodexTurnTokenFailure,
  isTransientCodexFailure,
} from './codex-cli';
import { CodexAuthProvider } from './codex-auth';
import { getManagedCodexAppServer } from './codex-app-server';
import { ClaudeCodeProvider } from './claude-code';
import { GrokBuildProvider } from './grok-build';
import { CodeBuddyProvider } from './codebuddy';
import { WorkBuddyDesktopProvider } from './workbuddy-desktop';
import {
  locateWorkBuddyDesktopApp,
  resolveWorkBuddyDesktopRuntime,
} from './workbuddy-desktop-runtime';
import { FreebuffProvider } from './freebuff-cli';
import { OmnirushCliProvider } from './omnirush-cli';
import { isModelEnabledInCatalog, resolveEnabledModelIds } from './model-availability';
import { OpenCodeCliProvider } from './opencode-cli';
import { FREEBUFF_CLI_DEFAULT_MODEL_ID } from './freebuff-bundled-catalog';
import { ensureFreebuffRuntimeReady } from './freebuff-runtime';
import { CodebuffProvider } from './codebuff';
import { AntigravityProvider } from './antigravity';
import { CursorProvider } from './cursor';
import { DevinProvider } from './devin';
import { ClineProvider } from './cline';
import { HundredMillionSeekProvider } from './hundredmillionseek';
import { NumesProvider } from './numes';
import { CoarenaProvider } from './coarena';
import { CrowLLMProvider } from './crowllm';
import { RadeonProvider } from './radeon';
import { RuncrateProvider } from './runcrate';
import { TokenHarborProvider } from './tokenharbor';
import { CCodeProvider } from './ccode';
import { KiloCodeProvider } from './kilo-cli';
import { CommandCodeProvider } from './command-code';
import { HopliteProvider } from './hoplite';
import { BedrockProvider } from './bedrock';
import { hasAwsCredentialSource, scanAwsCredentialSources } from './aws-credential-scan';
import { GitLabProvider, normalizeGitLabBaseUrl, verifyGitLabDuoAccess } from './gitlab';
import { SapAiProvider, verifySapAiConnection } from './sapai';
import {
  GITHUB_MODELS_CATALOG_URL,
  GitHubModelsProvider,
  githubModelsHeaders,
  parseGitHubModelsCatalog,
} from './github-models';
import { NOTION_API_VERSION, NOTION_BASE_URL, NotionProvider } from './notion';
import { CustomProvider, normalizeCustomProviderBaseUrl, probeCustomProvider } from './custom';
import { AcpAgentProvider } from './acp/provider';
import {
  acpProviderName,
  isAcpProviderName,
  toAcpAgentProviderConfig,
  toAcpProbeConfig,
  type AcpAgentDefinition,
} from './acp/agent-definitions';
import {
  acpStoreRoot,
  loadAcpAgentDefinitions,
  loadAcpAgentEnv,
  loadAcpProbeVerdicts,
  type AcpProbeVerdict,
} from './acp/agent-store';
import { getWireAdapter } from './wire-adapters/registry';
import { getCapabilityAdapter, resolveCapabilityConfig } from './capabilities';
import {
  detectCodexCLILogin,
  detectClaudeCodeLogin,
  detectGrokCLILogin,
  detectCodeBuddyCLILogin,
  detectAntigravityCLILogin,
  detectCursorCLILogin,
  detectDevinCLILogin,
  detectOmnirushCLILogin,
  detectOpenCodeCLILogin,
  discoverFreebuffAccounts,
} from './auth-utils';
import { cliAutoEnableCreds, probeCliConnection, whichBinary } from './cli-detection';
import { discoverCliAccounts } from './cli-accounts';
import { type ProviderDeployment, getProviderDisplay } from './provider-display';
import {
  CLI_HARNESS_PROVIDERS,
  MANAGED_CLI_PROVIDERS,
  LOCAL_PROVIDER_KEYS,
  UNSUPPORTED_CHAT_PROVIDER_NAMES,
  DEDICATED_CAPABILITY_PROVIDER_NAMES,
  generateProviderLabel,
  unavailableProviderReason,
  inferProviderDeployment,
} from './provider-taxonomy';

// The taxonomy sets live in `provider-taxonomy.ts`; re-exported so existing
// import sites and tests keep working against the historical registry path.
export { UNSUPPORTED_CHAT_PROVIDER_NAMES, DEDICATED_CAPABILITY_PROVIDER_NAMES };
import {
  providerExecutionCapabilities,
  type ProviderExecutionCapabilities,
} from '@koryphaios/shared';
import { KimiCodeProvider } from './kimicode';
import { resolveKimiCodeAccessToken } from './kimicode-auth';
import { secureDecrypt, isUsingSecureEncryption } from '../security';
import {
  resolveModel,
  isLegacyModel,
  registerLiveModelResolver,
  lifecycleCapabilities,
  type LifecycleCapabilities,
  type StreamRequest,
  type ProviderEvent,
  type ProviderMessage,
  type Provider,
} from './types';
import { CapabilityRegistry } from './CapabilityRegistry';
import { withRetry } from './utils';
import { recordUsage as creditRecordUsage } from '../credit-accountant';
import {
  ENV_API_KEY_MAP,
  ENV_URL_MAP,
  ENV_AUTH_TOKEN_MAP,
  LLAMACPP_DEFAULT,
  LMSTUDIO_DEFAULT,
  BASE_URL_PLACEHOLDERS,
  PROVIDER_AUTH_MODE,
  providerDefaultBaseUrl,
} from './constants';
import {
  providerStreamFailure,
  safeProviderDiagnostic,
  safeProviderFailureMessage,
  safeUpstreamDetail,
  transientExhaustedMessage,
} from './provider-diagnostics';
import {
  isRetriableProviderFailure,
  providerRetryDelayMs,
  SAME_MODEL_MAX_RETRIES,
  waitForProviderRetry,
  CARRIED_TOOL_RESULTS_MAX,
  carriedToolKey,
  toCarriedToolMessage,
} from './provider-retry';
import { verifyRuntimeCompletion } from './runtime-verification';
import { catalogRefreshTier, getCatalogRefreshScheduler } from './catalog-refresh';
import { PROJECT_ROOT } from '../runtime/paths';
import { syncProviderConfigsToConfig } from '../runtime/config';
import { hydrateProviderEnvFromLoginShell } from '../runtime/login-shell-env';
import {
  envVarMaterial,
  isProviderAutodetectDisabled,
  localServerCandidate,
  providerEnvNamesForHydration,
} from './provider-autodetect';
import { enforceChatProviderIsolation } from './chat-isolation';
import { withBridgeWorkspace } from './bridge-grant';
import { currentProviderExecutionScope } from './execution-scope';

// Circuit breaker tuning
const CIRCUIT_THRESHOLD = 5;
const CIRCUIT_TIMEOUT = 60_000; // 1 minute

/**
 * Same-model retries for transient failures before falling through to the
 * next model in the fallback chain. CLI harnesses (Codex) YIELD an error
 * event on nonzero exit instead of throwing, so the retry check must cover
 * yielded errors too — not just thrown ones. The budget, the backoff, and the
 * retry decision live in `provider-retry` so auxiliary calls that invoke
 * `streamResponse` directly get the identical policy.
 */

/**
 * Upper bound for the connect-time live model catalog fetch in
 * setCredentials. Explicit connects await the provider's real model list so
 * the picker shows it immediately; this cap guarantees a slow catalog can
 * never hang the connect request (verification already proved the endpoint,
 * and background discovery keeps going).
 */
/**
 * Minimum gap between two user-requested refreshes of the SAME provider.
 *
 * A CLI-backed refresh spawns a subprocess with a multi-second probe timeout, so
 * an impatient double-click must coalesce rather than queue a second spawn. Ten
 * seconds is below the threshold of noticing but well above any duplicate click.
 */
const MANUAL_PROVIDER_REFRESH_COOLDOWN_MS = 10_000;

const CONNECT_CATALOG_TIMEOUT_MS = 15_000;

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
  // Antigravity subscription — runs the official `agy` CLI harness (no direct API calls).
  antigravity: (c) => new AntigravityProvider(c),
  // Cursor subscription — runs the official `cursor-agent` CLI harness (no API key).
  cursor: (c) => new CursorProvider(c),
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
  override isAvailable(): boolean {
    return !this.config.disabled && !!this.config.baseUrl?.trim();
  }
}

class ProviderRegistry {
  private providers = new Map<ProviderName, Provider>();
  private providerConfigs = new Map<ProviderName, ProviderConfig>();
  private circuitStates = new Map<ProviderName, CircuitState>();
  /**
   * Same-model retry counts by `${provider}:${cause}` (`transient` or
   * `turn-token-stale-binding`). Process-local health signal so bridge
   * flapping is visible instead of silent; never affects routing.
   */
  private retryCauseCounts = new Map<string, number>();
  /** Process-local probe verdicts. Credential/file presence is tracked separately. */
  private verificationRecords = new Map<ProviderName, ProviderVerificationRecord>();
  private cliAutoConnectInFlight: Promise<void> | null = null;
  private cliAutoConnectCheckedAt = 0;
  /** Where each auto-detected connection's material came from (env var name,
   *  AWS source, local server URL). Powers the status badge; never persisted. */
  private autoDetectedSources = new Map<ProviderName, string>();
  /** Providers the user disconnected this session; autodetect never revives them. */
  private userDisconnected = new Set<ProviderName>();
  /** Last autodetect attempt per provider, keyed by a hash of the material so a
   *  changed credential re-probes while an unchanged failure backs off. */
  private autoDetectAttempts = new Map<
    ProviderName,
    { fingerprint: string; at: number; success: boolean }
  >();
  private modelCatalogRefreshInFlight: Promise<void> | null = null;

  /** Per-provider guard for the user-facing Refresh button, so repeated clicks
   *  cannot stack CLI spawns or overlapping verification probes. */
  private providerRefreshInFlight = new Map<ProviderName, Promise<ProviderRefreshResult>>();
  private providerRefreshLastAt = new Map<ProviderName, number>();
  /** IDs of user-defined custom providers (e.g. "custom:my-llm"). */
  private customProviderIds = new Set<ProviderName>();
  /** IDs of user-registered ACP agents (`acp:<id>`); kept apart from endpoint customs. */
  private acpAgentIds = new Set<ProviderName>();
  /** Capability-based model selection — replaces blind first-match fallback. */
  private capabilityRegistry: CapabilityRegistry | undefined;

  constructor(private config?: KoryphaiosConfig) {
    this.initializeAll();
    // Let resolveTrustedContextWindow consult live-discovered model defs
    // (context windows the provider API / CLI reported itself).
    registerLiveModelResolver((modelId, provider) => {
      const p = this.get(provider);
      if (!p) return undefined;
      try {
        return p
          .listModels()
          .find(
            (m) =>
              m.id === modelId ||
              m.apiModelId === modelId ||
              m.name === modelId ||
              m.realModelId === modelId ||
              m.aliases?.includes(modelId),
          );
      } catch (err: unknown) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'Failed to resolve live model definition',
        );
        return undefined;
      }
    });
    // Initialize capability-based model selection (lazy import to avoid
    // circular dependency — CapabilityRegistry imports from this file).
    this.capabilityRegistry = new CapabilityRegistry(this);
  }

  private getVisibleProviderNames(): ProviderName[] {
    return [
      ...(Object.keys(PROVIDER_AUTH_MODE) as ProviderName[]),
      ...this.customProviderIds,
      ...this.acpAgentIds,
    ];
  }

  /** Auth mode for a provider, defaulting to api_key for user-defined custom providers. */
  private authModeFor(name: ProviderName): ProviderAuthMode {
    return PROVIDER_AUTH_MODE[name] ?? 'api_key';
  }

  /** Get all current provider configurations. */
  getConfigs(): Record<string, ProviderConfig> {
    const configs: Record<string, ProviderConfig> = {};
    for (const [name, config] of this.providerConfigs) {
      configs[name] = config;
    }
    return configs;
  }

  /** Get a specific provider by name. */
  get(name: ProviderName): Provider | undefined {
    const scope = currentProviderExecutionScope();
    if (scope) return scope.providers.get(name);
    return this.providers.get(name);
  }

  /** Get adapters with enough local configuration to attempt work. */
  getAvailable(): Provider[] {
    return [...(currentProviderExecutionScope()?.providers ?? this.providers).values()].filter(
      (p) => p.isAvailable(),
    );
  }

  /** Check if circuit breaker is open for a provider */
  private isCircuitOpen(name: ProviderName): boolean {
    const state = this.circuitStates.get(name);
    if (!state) return false;

    if (state.isOpen) {
      // Check if we should close it
      if (Date.now() - state.lastFailure > CIRCUIT_TIMEOUT) {
        state.isOpen = false;
        state.failures = 0;
        return false;
      }
      return true;
    }
    return false;
  }

  /** Record a failure for circuit breaker */
  private recordFailure(name: ProviderName): void {
    let state = this.circuitStates.get(name);
    if (!state) {
      state = { failures: 0, lastFailure: 0, isOpen: false };
      this.circuitStates.set(name, state);
    }

    state.failures++;
    state.lastFailure = Date.now();

    if (state.failures >= CIRCUIT_THRESHOLD) {
      state.isOpen = true;
      providerLog.warn({ provider: name, failures: state.failures }, 'Circuit breaker opened');
    }
  }

  /** Record a success for circuit breaker */
  private recordSuccess(name: ProviderName): void {
    const state = this.circuitStates.get(name);
    if (state) {
      state.failures = 0;
      state.isOpen = false;
    }
  }

  /** Snapshot of same-model retry counts by `${provider}:${cause}`. */
  getRetryCauseCounts(): Record<string, number> {
    return Object.fromEntries(this.retryCauseCounts);
  }

  /** Classify a retried failure for health visibility. Counts only; the
   *  retry decision itself stays in the call sites. Returns the cause key. */
  private recordRetryCause(provider: ProviderName, message: unknown): string {
    const cause =
      provider === 'codex' || provider === 'codex-auth'
        ? isCodexTurnTokenFailure(message)
          ? 'turn-token-stale-binding'
          : 'transient'
        : 'transient';
    const key = `${provider}:${cause}`;
    this.retryCauseCounts.set(key, (this.retryCauseCounts.get(key) ?? 0) + 1);
    return cause;
  }

  private hasDetectedConnectionMaterial(
    name: ProviderName,
    config: ProviderConfig | undefined,
    providerAvailable: boolean,
  ): boolean {
    if (providerAvailable) return true;
    if (!config) return false;
    // A disabled, unverified API-key provider can still have a saved key for
    // retry. Presence is not authentication and must not enable the adapter.
    if (config.disabled) return !!config.apiKey?.trim();
    if (config.custom) return !!config.baseUrl?.trim();
    const authMode = this.authModeFor(name);
    if (authMode === 'env_auth') {
      // A system AWS credential source OR credentials the user entered in
      // Settings (access key ID + secret access key) both count as detected.
      return this.hasBedrockEnvironment() || !!(config.apiKey && config.authToken);
    }
    if (authMode === 'base_url_only') return !!config.baseUrl?.trim();
    if (authMode === 'auth_only') return !!config.authToken?.trim();
    if (authMode === 'api_key_or_auth') {
      return !!(config.apiKey?.trim() || config.authToken?.trim());
    }
    return !!config.apiKey?.trim();
  }

  async autoConnectCliProviders(force = false): Promise<void> {
    if (this.cliAutoConnectInFlight) return this.cliAutoConnectInFlight;
    if (!force && Date.now() - this.cliAutoConnectCheckedAt < 5_000) return;

    const names = new Set<ProviderName>(
      process.env.KORY_DISABLE_CLI_AUTODETECT ? [] : CLI_HARNESS_PROVIDERS,
    );
    for (const [name, config] of this.providerConfigs) {
      if (process.env.KORY_DISABLE_CLI_AUTODETECT && CLI_HARNESS_PROVIDERS.has(name)) continue;
      // Custom endpoints are user-owned network targets. New definitions are
      // probed before they are saved; legacy definitions stay configured until
      // an explicit Refresh or a real runtime request supplies fresh evidence.
      // A cold status read must never wait on an arbitrary custom endpoint.
      if (config.custom && !force) continue;
      const verification = this.verificationRecords.get(name);
      if (!config.disabled && (!verification || (force && verification.state !== 'verified'))) {
        names.add(name);
      }
    }
    let verificationChanged = false;
    this.cliAutoConnectInFlight = Promise.all(
      [...names].map(async (name) => {
        if (this.config?.providers?.[name]?.disabled === true) return;
        const providerConfig = this.providerConfigs.get(name);
        if (providerConfig?.disabled) {
          if (!CLI_HARNESS_PROVIDERS.has(name) || !cliAutoEnableCreds(name)) return;
          const result = await this.setCredentials(name, {});
          verificationChanged ||= result.success;
          return;
        }
        if (this.verificationRecords.get(name)?.state === 'verified') return;
        const before = providerConfig?.lastVerifiedAt;
        await this.verifyConnection(name);
        verificationChanged ||= providerConfig?.lastVerifiedAt !== before;
      }),
    )
      .then(() => this.autoDetectProviders(force))
      .then((autoDetected) => {
        verificationChanged ||= autoDetected;
        if (verificationChanged && process.env.NODE_ENV !== 'test') {
          syncProviderConfigsToConfig(PROJECT_ROOT, this.getConfigs());
        }
      })
      .finally(() => {
        this.cliAutoConnectCheckedAt = Date.now();
        this.cliAutoConnectInFlight = null;
      });

    return this.cliAutoConnectInFlight;
  }

  /**
   * Connect built-in providers whose connection material already exists on
   * this machine — env API keys/auth tokens, AWS credentials for Bedrock, and
   * running local model servers — but only after each provider's real
   * verification probe succeeds. Material is runtime-only: it is never
   * persisted, so a removed env var or a stopped server simply isn't
   * connected next launch. An in-session Disconnect or a persisted
   * `disabled: true` always wins. Opt out with
   * KORY_DISABLE_PROVIDER_AUTODETECT=1 (KORY_DISABLE_CLI_AUTODETECT=1 gates it
   * too). Returns whether anything got enabled.
   */
  async autoDetectProviders(force = false): Promise<boolean> {
    if (isProviderAutodetectDisabled()) return false;
    // Packaged/background launches inherit no shell rc exports; adopt the
    // allowlisted provider vars from the login shell before scanning.
    await hydrateProviderEnvFromLoginShell(providerEnvNamesForHydration());

    interface AutoDetectCandidate {
      name: ProviderName;
      creds: { authToken?: string; baseUrl?: string };
      fingerprint: string;
      label: string;
    }
    const candidates: AutoDetectCandidate[] = [];

    for (const name of Object.keys(PROVIDER_AUTH_MODE) as ProviderName[]) {
      if (CLI_HARNESS_PROVIDERS.has(name) || MANAGED_CLI_PROVIDERS.has(name)) continue;
      if (this.customProviderIds.has(name) || String(name).startsWith('custom:')) continue;
      if (UNSUPPORTED_CHAT_PROVIDER_NAMES.has(name)) continue;
      if (unavailableProviderReason(name)) continue;
      if (this.userDisconnected.has(name)) continue;
      if (this.providerConfigs.get(name)?.disabled !== true) continue;
      if (this.config?.providers?.[name]?.disabled === true) continue;

      const authMode = this.authModeFor(name);
      let creds: AutoDetectCandidate['creds'] | null = null;
      let material: string | null = null;
      let label: string | null = null;
      // Failed local-server probes cool down fast (a server can start any
      // moment); failed credential probes back off for much longer.
      let retryCooldownMs = 10 * 60_000;

      if (authMode === 'env_auth') {
        if (this.hasBedrockEnvironment()) {
          creds = {};
          material = scanAwsCredentialSources().description || 'aws';
          label = 'AWS credentials';
        }
      } else if (authMode === 'base_url_only') {
        const url = localServerCandidate(name);
        if (url) {
          creds = { baseUrl: url };
          material = url;
          label = `Local server · ${url}`;
          retryCooldownMs = 60_000;
        }
      } else {
        const key =
          authMode === 'api_key' || authMode === 'api_key_or_auth'
            ? envVarMaterial(name, 'apiKey')
            : null;
        const token =
          authMode === 'auth_only' || authMode === 'api_key_or_auth'
            ? envVarMaterial(name, 'authToken')
            : null;
        if (key) {
          // The apiKey slot stays empty: setCredentials resolves it from the
          // env itself, so a failed probe retains nothing.
          creds = {};
          material = key.value;
          label = key.envVar;
        } else if (token) {
          creds = { authToken: token.value };
          material = token.value;
          label = token.envVar;
        }
      }
      if (!creds || !material || !label) continue;

      // Only the fingerprint is stored — never the raw credential material.
      const fingerprint = createHash('sha256').update(`${name}\0${material}`).digest('hex');
      const attempt = this.autoDetectAttempts.get(name);
      if (attempt?.fingerprint === fingerprint) {
        // Identical material already connected; do not churn re-probes.
        if (attempt.success) continue;
        if (!force && Date.now() - attempt.at < retryCooldownMs) continue;
      }
      candidates.push({ name, creds, fingerprint, label });
    }

    let enabledAny = false;
    let index = 0;
    const workers = Array.from({ length: Math.min(4, candidates.length) }, async () => {
      while (index < candidates.length) {
        const candidate = candidates[index++];
        const result = await this.setCredentials(candidate.name, candidate.creds, {
          autoDetected: true,
        });
        this.autoDetectAttempts.set(candidate.name, {
          fingerprint: candidate.fingerprint,
          at: Date.now(),
          success: result.success,
        });
        if (result.success) {
          this.autoDetectedSources.set(candidate.name, candidate.label);
          enabledAny = true;
        }
      }
    });
    await Promise.all(workers);
    return enabledAny;
  }

  /** Get explicit detection, verification, availability, and model status for every provider. */
  getStatus(options: { refreshModels?: boolean } = {}): Array<{
    name: ProviderName;
    enabled: boolean;
    authenticated: boolean;
    adapterAvailable: boolean;
    credentialDetected: boolean;
    connectionState:
      'not_configured' | 'detected' | 'verified' | 'failed' | 'unknown' | 'unavailable';
    verifiedAt?: number;
    verificationScope?: ProviderVerificationScope;
    verificationError?: string;
    endpointUrl?: string;
    modelCatalogUrl?: string;
    modelDiscoveryHttpStatus?: number;
    models: string[];
    allAvailableModels: ReturnType<Provider['listModels']>;
    modelCatalogAuthoritative?: boolean;
    selectedModels: string[];
    hideModelSelector: boolean;
    /** Selected effective context budget; undefined means the maximum tier. */
    contextWindow?: number;
    /** Real context tiers reported by this provider's live model catalog. */
    contextWindowOptions: number[];
    /** Where auto-detected connection material came from (env var, AWS, local URL). */
    autoDetectedSource?: string;
    authMode: ProviderAuthMode;
    supportsApiKey: boolean;
    supportsAuthToken: boolean;
    requiresBaseUrl: boolean;
    requiresDeployment?: boolean;
    deploymentName?: string;
    circuitOpen: boolean;
    error?: string;
    extraAuthModes?: Array<{ id: string; label: string; description?: string }>;
    /** Placeholder for base URL input; backend is single source of truth so UI does not hardcode endpoints. */
    baseUrlPlaceholder?: string;
    /** True for user-defined custom providers. */
    custom?: boolean;
    /** Display label for custom providers. */
    label?: string;
    iconPath?: string;
    customIcon?: ProviderConfig['customIcon'];
    deployment?: 'cloud' | 'api' | 'local' | 'hybrid';
    execution?: ProviderExecutionCapabilities;
    /** Read-only lifecycle contract (interrupt, resume, rollback...). Conservative default when the adapter declares none. */
    lifecycle?: LifecycleCapabilities;
    description?: string;
    credentialUrl?: string;
  }> {
    const scope = currentProviderExecutionScope();
    if (scope)
      return [...scope.providers.values()].map((provider) => ({
        name: provider.name,
        enabled: !provider.config.disabled,
        authenticated: provider.isAvailable(),
        adapterAvailable: provider.isAvailable(),
        credentialDetected: true,
        connectionState: provider.isAvailable() ? ('verified' as const) : ('unavailable' as const),
        models: provider.listModels().map((model) => model.id),
        allAvailableModels: gateModelParametersToForwarded(provider, provider.listModels()),
        selectedModels: provider.listModels().map((model) => model.id),
        hideModelSelector: false,
        contextWindowOptions: Array.from(
          new Set(provider.listModels().flatMap((model) => model.contextWindowOptions ?? [])),
        ).sort((a, b) => a - b),
        authMode: 'api_key' as const,
        supportsApiKey: false,
        supportsAuthToken: false,
        requiresBaseUrl: false,
        circuitOpen: false,
        label: provider.config.label ?? String(provider.name),
      }));
    const names = this.getVisibleProviderNames();
    // A status read means the user is looking at the provider surface (Settings,
    // the model picker, the composer). That counts as activity for the adaptive
    // catalog scheduler, so returning to the app refreshes what is stale instead
    // of waiting out an idle-backoff interval.
    getCatalogRefreshScheduler()?.noteActivity();
    const result: Array<{
      name: ProviderName;
      enabled: boolean;
      authenticated: boolean;
      adapterAvailable: boolean;
      credentialDetected: boolean;
      connectionState:
        'not_configured' | 'detected' | 'verified' | 'failed' | 'unknown' | 'unavailable';
      verifiedAt?: number;
      verificationScope?: ProviderVerificationScope;
      verificationError?: string;
      endpointUrl?: string;
      modelCatalogUrl?: string;
      modelDiscoveryHttpStatus?: number;
      models: string[];
      allAvailableModels: ReturnType<Provider['listModels']>;
      modelCatalogAuthoritative?: boolean;
      selectedModels: string[];
      hideModelSelector: boolean;
      contextWindow?: number;
      contextWindowOptions: number[];
      autoDetectedSource?: string;
      authMode: ProviderAuthMode;
      supportsApiKey: boolean;
      supportsAuthToken: boolean;
      requiresBaseUrl: boolean;
      requiresDeployment?: boolean;
      deploymentName?: string;
      configurationBlocked?: boolean;
      circuitOpen: boolean;
      error?: string;
      extraAuthModes?: Array<{ id: string; label: string; description?: string }>;
      baseUrlPlaceholder?: string;
      custom?: boolean;
      label?: string;
      iconPath?: string;
      customIcon?: ProviderConfig['customIcon'];
      deployment?: 'cloud' | 'api' | 'local' | 'hybrid';
      execution?: ProviderExecutionCapabilities;
      lifecycle?: LifecycleCapabilities;
      description?: string;
      credentialUrl?: string;
    }> = [];

    for (const name of names) {
      const provider = this.providers.get(name);
      const config = this.providerConfigs.get(name);
      const isCustom = this.customProviderIds.has(name) || !!config?.custom;
      const authMode = this.authModeFor(name);
      const circuitOpen = this.isCircuitOpen(name);

      const isProviderAvailable = provider?.isAvailable() ?? false;
      const isEnabled = config ? !config.disabled : false;
      const credentialDetected = this.hasDetectedConnectionMaterial(
        name,
        config,
        isProviderAvailable,
      );
      const verification = this.verificationRecords.get(name);
      let allModels = [] as ReturnType<Provider['listModels']>;
      if (isEnabled) {
        if (provider) {
          if (options.refreshModels) {
            provider.refreshModels?.(true);
          }
          allModels = provider.listModels();
        }
      }

      // Before account-owned Freebuff catalogs existed, the provider persisted
      // its CLI-default sentinel as the only selected model. That sentinel is
      // a selection policy, not an entitlement restriction: once account rows
      // are available, treating it as an explicit filter hides every real
      // Freebuff model from the main picker. Preserve explicit multi-model
      // selections, but expand this legacy default-only state to the catalog.
      const configuredSelectedModels = config?.selectedModels ?? [];
      const selectedModels =
        name === 'freebuff' &&
        configuredSelectedModels.length === 1 &&
        configuredSelectedModels[0] === FREEBUFF_CLI_DEFAULT_MODEL_ID &&
        allModels.some((model) => model.apiModelId?.startsWith('freebuff/catalog-'))
          ? []
          : configuredSelectedModels;
      const hideModelSelector = config?.hideModelSelector ?? false;
      // Only real tiers reported by a provider's own catalog can appear in the
      // context selector. A generated ladder would offer budgets the CLI does
      // not accept.
      const contextWindowOptions = Array.from(
        new Set(allModels.flatMap((model) => model.contextWindowOptions ?? [])),
      ).sort((a, b) => a - b);
      const providerUnavailableReason = unavailableProviderReason(name);
      // A failed background refresh keeps the last good catalog (see
      // refreshModelsInBackground), so a stale discovery error must not be
      // shown while the provider still reports models — that is exactly the
      // "Connected · 23/23 models enabled" alongside "No models were
      // reported" contradiction. Discovery trouble is surfaced only when
      // there is actually nothing to offer.
      const discoveryFailure = provider?.getModelDiscoveryError?.();
      // A cold catalog read starts discovery and returns the models already
      // cached, which is none on the first read. Reporting that as a discovery
      // failure made every first visit to a provider card flash "No models were
      // reported" before the request it just started had a chance to finish.
      const discoveryInFlight = provider?.isModelDiscoveryInFlight?.() === true;
      const modelDiscoveryError =
        providerUnavailableReason ??
        (isEnabled &&
        isProviderAvailable &&
        !hideModelSelector &&
        allModels.length === 0 &&
        !discoveryInFlight
          ? (discoveryFailure ??
            'No models were reported by this configured provider. Refresh discovery or check its account and CLI/API authentication.')
          : undefined);

      // All-stale selections resolve to zero live entries → unfiltered,
      // matching the picker rule that an empty enabled list means "all".
      const enabledModels = resolveEnabledModelIds(allModels, selectedModels);

      const blocksChatConfiguration = !!providerUnavailableReason;
      const connectionState = blocksChatConfiguration
        ? ('unavailable' as const)
        : verification?.state === 'verified' &&
            (isProviderAvailable || DEDICATED_CAPABILITY_PROVIDER_NAMES.has(name))
          ? ('verified' as const)
          : verification?.state === 'failed'
            ? ('failed' as const)
            : verification?.state === 'unknown'
              ? ('unknown' as const)
              : verification?.state === 'detected'
                ? ('detected' as const)
                : credentialDetected
                  ? ('detected' as const)
                  : isEnabled
                    ? ('unknown' as const)
                    : ('not_configured' as const);
      const requiresDeployment = name === 'azure' || name === 'azurecognitive' || name === 'sapai';
      const requiresBaseUrl =
        !blocksChatConfiguration &&
        (isCustom ||
          authMode === 'base_url_only' ||
          name === 'cloudflare' ||
          name === 'modal' ||
          name === 'azure' ||
          name === 'azurecognitive' ||
          name === 'sapai' ||
          // Self-managed GitLab is a different host, so the instance URL has to
          // be configurable even though gitlab.com is the default.
          name === 'gitlab' ||
          name === 'zai');
      const baseUrlPlaceholder: string | undefined = requiresBaseUrl
        ? (BASE_URL_PLACEHOLDERS[name] ??
          providerDefaultBaseUrl(name) ??
          (name === 'ollama'
            ? 'http://localhost:11434'
            : name === 'llamacpp'
              ? LLAMACPP_DEFAULT
              : name === 'lmstudio'
                ? LMSTUDIO_DEFAULT
                : isCustom
                  ? config?.baseUrl || 'https://your-endpoint.example/v1'
                  : undefined))
        : undefined;

      const display = getProviderDisplay(name);
      const endpointUrl = safeEndpointUrl(config?.baseUrl ?? providerDefaultBaseUrl(name));
      const modelCatalogUrl = endpointUrl ? `${endpointUrl}/models` : undefined;
      const discoveryStatus = provider as
        (Provider & { getModelDiscoveryHttpStatus?: () => number | undefined }) | undefined;
      const inferredDeployment = inferProviderDeployment(
        name,
        authMode,
        isCustom,
        display?.deployment,
      );

      result.push({
        name,
        enabled: isEnabled,
        // Keep the compatibility field truthful: detection and adapter
        // construction alone do not establish authenticated provider access.
        authenticated: connectionState === 'verified',
        adapterAvailable: isProviderAvailable,
        credentialDetected,
        connectionState,
        ...(verification &&
          (verification.state === 'verified' || verification.state === 'detected') && {
            verificationScope: verification.scope,
          }),
        ...(verification?.state === 'verified' && { verifiedAt: verification.checkedAt }),
        ...(verification?.error && { verificationError: verification.error }),
        ...(endpointUrl && { endpointUrl }),
        ...(modelCatalogUrl && { modelCatalogUrl }),
        ...(discoveryStatus?.getModelDiscoveryHttpStatus && {
          modelDiscoveryHttpStatus: discoveryStatus.getModelDiscoveryHttpStatus(),
        }),
        models: enabledModels,
        allAvailableModels: gateModelParametersToForwarded(provider, allModels),
        ...(provider?.isModelCatalogAuthoritative?.() === true
          ? { modelCatalogAuthoritative: true }
          : {}),
        selectedModels,
        hideModelSelector,
        ...(config?.contextWindow !== undefined ? { contextWindow: config.contextWindow } : {}),
        contextWindowOptions,
        ...(this.autoDetectedSources.has(name) && {
          autoDetectedSource: this.autoDetectedSources.get(name),
        }),
        authMode,
        supportsApiKey:
          !blocksChatConfiguration &&
          (isCustom ||
            authMode === 'api_key' ||
            authMode === 'api_key_or_auth' ||
            // Bedrock's env_auth mode also accepts explicit AWS keys in Settings.
            name === 'bedrock'),
        supportsAuthToken:
          !blocksChatConfiguration &&
          !CLI_HARNESS_PROVIDERS.has(name) &&
          (authMode === 'auth_only' || authMode === 'api_key_or_auth' || name === 'bedrock'),
        requiresBaseUrl,
        ...(requiresDeployment && { requiresDeployment: true }),
        ...(config?.deployment && { deploymentName: config.deployment }),
        ...(blocksChatConfiguration && { configurationBlocked: true }),
        circuitOpen,
        ...(modelDiscoveryError && { error: modelDiscoveryError }),
        ...(isCustom && {
          custom: true,
          label: config?.label ?? String(name),
          ...(config?.customIcon && { customIcon: config.customIcon }),
        }),
        ...(display?.label && !isCustom && { label: display.label }),
        // Auto-generate a human-readable label for providers without a display entry.
        ...(!display?.label &&
          !isCustom &&
          !String(name).startsWith('remote-') && {
            label: generateProviderLabel(String(name)),
          }),
        ...(display?.iconPath && { iconPath: display.iconPath }),
        deployment: inferredDeployment,
        execution: providerExecutionCapabilities(String(name), inferredDeployment),
        ...(provider && { lifecycle: lifecycleCapabilities(provider) }),
        ...(display?.credentialUrl && { credentialUrl: display.credentialUrl }),
        ...(baseUrlPlaceholder && { baseUrlPlaceholder }),
        // Remote providers (served by another machine) carry an agentic flag so
        // the composer can confirm the "your files go to the host" CLI flow.
        ...(String(name).startsWith('remote-') && {
          remote: true,
          remoteAgentic: (provider as { agentic?: boolean } | undefined)?.agentic === true,
          label: config?.label ?? String(name),
        }),
      });
    }

    return result;
  }

  /** Refresh model catalogs for enabled providers that expose a refresh hook. */
  async refreshModelCatalogs(): Promise<void> {
    if (this.modelCatalogRefreshInFlight) return this.modelCatalogRefreshInFlight;

    this.modelCatalogRefreshInFlight = this.refreshModelCatalogsInternal().finally(() => {
      this.modelCatalogRefreshInFlight = null;
    });
    return this.modelCatalogRefreshInFlight;
  }

  private async refreshModelCatalogsInternal(): Promise<void> {
    const refreshes: Promise<unknown>[] = [];
    // Subprocess-backed catalogs are refreshed one at a time. Fanning these out
    // together started every installed CLI at once — a single manual refresh
    // could launch a dozen processes on the user's machine, each with its own
    // multi-second probe timeout. Cheap HTTP catalogs stay fully parallel, since
    // one GET each cannot exhaust the machine.
    const cliBacked: Provider[] = [];
    const names = this.getVisibleProviderNames();

    for (const name of names) {
      const provider = this.providers.get(name);
      const config = this.providerConfigs.get(name);
      const isEnabled = config ? !config.disabled : false;
      if (!provider || !isEnabled) continue;

      // A forced status request probes custom-provider credentials immediately
      // before refreshing catalogs. If that probe failed, a second /models call
      // cannot add information and only repeats the rejected credential. The
      // next explicit verification remains free to retry this provider.
      const isCustom = config?.custom === true || this.customProviderIds.has(name);
      if (isCustom && this.verificationRecords.get(name)?.state === 'failed') continue;

      if (catalogRefreshTier(name) === 'cli') {
        cliBacked.push(provider);
        continue;
      }
      try {
        const result = provider.refreshModels?.(true);
        if (result && typeof (result as Promise<unknown>).then === 'function') {
          refreshes.push(result);
        }
      } catch (err: unknown) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'Provider model refresh failed (non-fatal)',
        );
        // Refresh failures are non-fatal here; provider status can still render
        // with cached/fallback models and users can retry manually from settings.
      }
    }

    if (refreshes.length > 0) {
      await Promise.allSettled(refreshes);
    }

    for (const provider of cliBacked) {
      try {
        await provider.refreshModels?.(true);
      } catch (err: unknown) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err), provider: provider.name },
          'CLI provider catalog refresh failed (non-fatal)',
        );
      }
    }

    // A manual refresh already paid for the catalogs it covered. Tell the
    // adaptive scheduler so it does not immediately repeat the same work.
    getCatalogRefreshScheduler()?.noteManualRefresh();
  }

  /**
   * Providers a background catalog refresh may poll: enabled, runnable, and
   * actually exposing a discovery hook. Providers with no `refreshModels` hook
   * serve a fixed list and must never appear here.
   */
  listModelCatalogRefreshTargets(): Provider[] {
    const targets: Provider[] = [];
    for (const provider of this.providers.values()) {
      const config = this.providerConfigs.get(provider.name);
      if (!config || config.disabled) continue;
      if (typeof provider.refreshModels !== 'function') continue;
      if (!provider.isAvailable()) continue;
      // Same reasoning as refreshModelCatalogsInternal: a custom provider whose
      // credential probe failed gains nothing from another /models attempt.
      const isCustom = config.custom === true || this.customProviderIds.has(provider.name);
      if (isCustom && this.verificationRecords.get(provider.name)?.state === 'failed') continue;
      if (this.isCircuitOpen(provider.name)) continue;
      targets.push(provider);
    }
    return targets;
  }

  /**
   * Refresh one provider's model catalog. Single-provider counterpart to
   * `refreshModelCatalogs`, used by the adaptive background scheduler so each
   * provider can run on its own cadence. Failures stay non-fatal.
   */
  async refreshModelCatalog(name: ProviderName): Promise<void> {
    const provider = this.providers.get(name);
    if (!provider) return;
    try {
      const result = provider.refreshModels?.(true);
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        await result;
      }
    } catch (err: unknown) {
      serverLog.debug(
        { provider: name, err: err instanceof Error ? err.message : String(err) },
        'Provider model refresh failed (non-fatal)',
      );
    }
  }

  /**
   * One provider's user-requested refresh: re-check it with the provider and
   * reload its model catalog.
   *
   * This is the per-provider counterpart to the all-provider paths, and it is
   * deliberately cheap by default: `verifyConnection` performs a real
   * configuration/catalog probe against the provider, which is enough to
   * confirm the credential still works. `runtimeCheck` additionally spends a
   * real generation, which is opt-in because it costs tokens.
   *
   * Coalesced per provider and rate-limited, because a CLI-backed refresh spawns
   * a subprocess and a held-down button would otherwise queue them up.
   */
  async refreshProviderAndVerify(
    name: ProviderName,
    options: { runtimeCheck?: boolean; now?: number } = {},
  ): Promise<ProviderRefreshResult> {
    const existing = this.providerRefreshInFlight.get(name);
    if (existing) return existing;

    // One clock for both the check and the recorded timestamp. Reading the wall
    // clock again at completion made the two disagree, so a caller supplying an
    // injected clock could be refused by a cooldown it never entered.
    const now = options.now ?? Date.now();
    const last = this.providerRefreshLastAt.get(name) ?? 0;
    if (last > 0 && now - last < MANUAL_PROVIDER_REFRESH_COOLDOWN_MS) {
      return { skipped: 'cooldown', name };
    }
    this.providerRefreshLastAt.set(name, now);

    const run = (async (): Promise<ProviderRefreshResult> => {
      // A previously open circuit would otherwise block the very probe the user
      // asked for.
      this.circuitStates.delete(name);
      this.clearKeyInvalid?.(name);

      let verification: ProviderVerificationResult | undefined;
      try {
        verification = await this.verifyConnection(name, undefined, {
          runtimeCheck: options.runtimeCheck === true,
        });
      } catch (err: unknown) {
        verification = {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      // Refresh regardless of the verification verdict: a provider can be
      // reachable for its catalog while the credential probe failed, and the
      // user explicitly asked for fresh lists.
      await this.refreshModelCatalog(name);
      // Stop the background scheduler from immediately repeating this work.
      getCatalogRefreshScheduler()?.noteManualRefresh();

      const status = this.getStatus().find((entry) => entry.name === name);
      return { name, verification, status };
    })().finally(() => {
      this.providerRefreshInFlight.delete(name);
    });

    this.providerRefreshInFlight.set(name, run);
    return run;
  }

  /** All provider types that can be added (for "Add provider" UI). Not filtered by auth. */
  getAvailableProviderTypes(): Array<{ name: ProviderName; authMode: ProviderAuthMode }> {
    return this.getVisibleProviderNames().map((name) => ({
      name,
      authMode: this.authModeFor(name),
    }));
  }

  /** Register (or update) a user-defined custom provider. Caller persists via getConfigs(). */
  registerCustomProvider(def: {
    id: ProviderName;
    label: string;
    kind?: 'openai' | 'anthropic' | 'gemini';
    adapter?: string;
    baseUrl: string;
    apiKey?: string;
    authToken?: string;
    headers?: Record<string, string>;
    models?: string[];
    catalogDetected?: boolean;
  }): { success: boolean; error?: string } {
    if (!def.baseUrl?.trim())
      return { success: false, error: 'Custom provider requires a base URL' };
    let normalizedBaseUrl: string;
    try {
      normalizedBaseUrl = normalizeCustomProviderBaseUrl(def.baseUrl);
    } catch (error: unknown) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Custom provider endpoint is invalid',
      };
    }
    const catalogDetectedAt = def.catalogDetected ? Date.now() : undefined;
    const previous = this.providerConfigs.get(def.id);
    const providerConfig: ProviderConfig = {
      name: def.id,
      custom: true,
      kind: def.kind ?? 'openai',
      label: def.label,
      baseUrl: normalizedBaseUrl,
      apiKey: def.apiKey?.trim() || undefined,
      authToken: def.authToken?.trim() || undefined,
      headers: def.headers,
      models: def.models,
      selectedModels: def.models ?? [],
      hideModelSelector: false,
      // Persist the catalog confirmation so the provider survives restarts
      // as detected instead of dropping to unconfigured.
      ...(catalogDetectedAt && {
        lastVerifiedAt: catalogDetectedAt,
        lastVerificationScope: 'catalog' as const,
        lastVerificationState: 'detected' as const,
      }),
      ...(previous?.customIcon && { customIcon: previous.customIcon }),
      // Only persist known adapter ids; an unknown one would silently break
      // inference at provider-construction time.
      ...(def.adapter && getWireAdapter(def.adapter) && { adapter: def.adapter }),
      disabled: false,
    };
    this.providerConfigs.set(def.id, providerConfig);
    this.customProviderIds.add(def.id);
    const provider = this.createProvider(def.id, providerConfig);
    if (!provider) {
      this.customProviderIds.delete(def.id);
      this.providerConfigs.delete(def.id);
      return { success: false, error: 'Failed to initialize custom provider' };
    }
    this.providers.set(def.id, provider);
    this.circuitStates.delete(def.id);
    if (catalogDetectedAt) {
      this.verificationRecords.set(def.id, {
        state: 'detected',
        checkedAt: catalogDetectedAt,
        scope: 'catalog',
      });
    } else {
      this.verificationRecords.delete(def.id);
    }
    providerLog.info(
      { provider: def.id, kind: providerConfig.kind, adapter: providerConfig.adapter },
      'Custom provider registered',
    );
    return { success: true };
  }

  /** Merge icon metadata without rebuilding or weakening the provider config. */
  setCustomProviderIcon(
    id: ProviderName,
    customIcon: ProviderConfig['customIcon'] | undefined,
  ): { success: boolean; error?: string } {
    const existing = this.providerConfigs.get(id);
    if (!existing?.custom || !this.customProviderIds.has(id)) {
      return { success: false, error: 'Custom provider not found' };
    }
    this.providerConfigs.set(id, {
      ...existing,
      customIcon,
    });
    return { success: true };
  }

  /**
   * Register or replace a user-registered ACP agent (`acp:<id>`). The provider
   * config carries the non-secret definition and the stored probe verdict; env
   * values are read from the agent secret store at turn time.
   */
  registerAcpAgentProvider(def: AcpAgentDefinition, verdict?: AcpProbeVerdict): void {
    const name = acpProviderName(def.id) as ProviderName;
    const providerConfig: ProviderConfig = {
      name,
      disabled: false,
      acpAgent: toAcpAgentProviderConfig(def, verdict ? toAcpProbeConfig(verdict) : undefined),
    };
    this.providerConfigs.set(name, providerConfig);
    this.acpAgentIds.add(name);
    this.providers.delete(name);
    this.circuitStates.delete(name);
    const provider = this.createProvider(name, providerConfig);
    if (provider) this.providers.set(name, provider);
    providerLog.info({ provider: name, probed: !!verdict?.ok }, 'ACP agent provider registered');
  }

  /** Remove a user-registered ACP agent provider. */
  removeAcpAgentProvider(id: string): void {
    const name = acpProviderName(id) as ProviderName;
    this.providers.delete(name);
    this.providerConfigs.delete(name);
    this.acpAgentIds.delete(name);
    this.circuitStates.delete(name);
    this.verificationRecords.delete(name);
    providerLog.info({ provider: name }, 'ACP agent provider removed');
  }

  /** Remove a user-defined custom provider. */
  removeCustomProvider(id: ProviderName): void {
    this.providers.delete(id);
    this.providerConfigs.delete(id);
    this.customProviderIds.delete(id);
    this.circuitStates.delete(id);
    this.verificationRecords.delete(id);
    providerLog.info({ provider: id }, 'Custom provider removed');
  }

  /** Register a REMOTE provider (inference served by another machine's host).
   *  Appears in the picker like any provider; the manager runs tools locally. */
  registerRemoteProvider(provider: Provider): void {
    const id = provider.name;
    this.providerConfigs.set(id, provider.config);
    this.customProviderIds.add(id);
    this.providers.set(id, provider);
    this.circuitStates.delete(id);
    providerLog.info({ provider: id }, 'Remote provider registered');
  }

  /** Remove every registered remote provider (id prefix `remote-`). */
  clearRemoteProviders(): void {
    for (const id of [...this.customProviderIds]) {
      if (String(id).startsWith('remote-')) this.removeCustomProvider(id);
    }
  }

  /**
   * True when the provider earned explicit trust for auto-routing: a verified
   * credential, or a user-owned custom endpoint (creating one is explicit by
   * definition). Everything else — env-detected keys, CLI login markers,
   * never-probed configs — ranks as fallback. Auto-detection therefore fills
   * gaps but never outranks a provider the user verified.
   */
  isTrustedForRouting(name: ProviderName): boolean {
    if (this.customProviderIds.has(name) || this.providerConfigs.get(name)?.custom) return true;
    // A user-registered ACP agent is an explicit act, like creating a custom endpoint.
    if (this.acpAgentIds.has(name)) return true;
    return this.verificationRecords.get(name)?.state === 'verified';
  }

  /** Find the best available provider for a given model ID. */
  findProviderForModel(modelId: string): Provider | undefined {
    for (const provider of this.getAvailable()) {
      if (this.isCircuitOpen(provider.name)) continue;

      const config = this.providerConfigs.get(provider.name);
      const selected = config?.selectedModels ?? [];

      const listed = provider.listModels();
      const known = listed.some((m) => m.id === modelId || m.aliases?.includes(modelId));
      if (selected.length > 0 && !selected.includes(modelId) && !known) {
        continue;
      }

      if (known) {
        return provider;
      }
    }
    return undefined;
  }

  /** Resolve the provider that should handle a model. */
  resolveProvider(modelId: string, preferredProvider?: ProviderName): Provider | undefined {
    const scope = currentProviderExecutionScope();
    if (scope) {
      const candidates = preferredProvider
        ? [scope.providers.get(preferredProvider)]
        : [...scope.providers.values()];
      return candidates.find(
        (provider) =>
          provider?.isAvailable() &&
          provider
            .listModels()
            .some((model) => model.id === modelId || model.aliases?.includes(modelId)),
      );
    }
    const modelDef = resolveModel(modelId);

    if (modelDef) {
      const catalogProvider = this.providers.get(modelDef.provider);
      if (catalogProvider?.isAvailable() && !this.isCircuitOpen(catalogProvider.name))
        return catalogProvider;
      // Catalog provider missing or unavailable: try user's preferred provider if it can serve this model, then any available provider.
      if (preferredProvider) {
        const preferred = this.providers.get(preferredProvider);
        if (
          preferred?.isAvailable() &&
          !this.isCircuitOpen(preferredProvider) &&
          preferred.listModels().some((m) => m.id === modelId)
        )
          return preferred;
      }
      return this.findProviderForModel(modelId);
    }

    if (preferredProvider) {
      const preferred = this.providers.get(preferredProvider);
      if (preferred?.isAvailable() && !this.isCircuitOpen(preferredProvider)) return preferred;
    }
    return this.findProviderForModel(modelId);
  }

  /** Return the best available model for "auto" fallback, using
   *  capability-based scoring instead of blind first-match. Falls back to
   *  the original first-match behavior if the capability registry returns
   *  nothing (e.g. all providers have open circuit breakers). */
  getFirstAvailableRouting(): { model: string; provider: ProviderName } | undefined {
    if (currentProviderExecutionScope()) {
      for (const provider of this.getAvailable()) {
        const model = provider.listModels()[0];
        if (model) return { model: model.id, provider: provider.name };
      }
      return undefined;
    }
    // Try capability-based selection first — picks the best model by tier,
    // context window, and capabilities rather than insertion order.
    const capability = this.capabilityRegistry?.findBestModel({
      preferredTier: 'flagship',
    });
    if (capability) return capability;
    // Fallback: original blind first-match for edge cases where the
    // capability registry has no candidates (e.g. all legacy models).
    for (const provider of this.getAvailable()) {
      if (provider.name === 'vertexai' || this.isCircuitOpen(provider.name)) continue;
      const models = provider.listModels().filter((m) => !isLegacyModel(m));
      const first = models[0];
      if (first) return { model: first.id, provider: provider.name as ProviderName };
    }
    return undefined;
  }

  /** Execute a stream request with automatic retries and circuit breaker. */
  async *executeWithRetry(
    request: StreamRequest,
    preferredProvider?: ProviderName,
    fallbackChain: string[] = [],
  ): AsyncGenerator<ProviderEvent> {
    const scope = currentProviderExecutionScope();
    if (scope && request.sessionId !== scope.sessionId) {
      yield { type: 'error', error: 'Device provider credentials belong to a different chat.' };
      return;
    }
    const chain = [request.model, ...fallbackChain];
    // A real completion is the strongest activity signal available: the user is
    // actively using this provider, so its catalog should not be sitting on an
    // idle-backoff interval while a turn runs.
    getCatalogRefreshScheduler()?.noteActivity();

    for (let i = 0; i < chain.length; i++) {
      const currentModel = chain[i];
      const provider = this.resolveProvider(currentModel, i === 0 ? preferredProvider : undefined);
      if (request.requiredProvider && provider?.name !== request.requiredProvider) {
        yield {
          type: 'error',
          error:
            'The authorized provider is unavailable. Remote inference cannot use a different provider.',
        };
        return;
      }

      if (!provider) {
        if (i === chain.length - 1) {
          yield { type: 'error', error: `No available provider for model: ${currentModel}` };
          return;
        }
        providerLog.warn({ model: currentModel }, 'No provider available, trying fallback');
        continue;
      }

      // Check circuit breaker
      if (this.isCircuitOpen(provider.name)) {
        providerLog.warn({ provider: provider.name }, 'Circuit breaker open, skipping');
        if (i === chain.length - 1) {
          yield { type: 'error', error: `Provider ${provider.name} circuit breaker open` };
          return;
        }
        continue;
      }

      // Every dispatch path (including remote turns and fallback routes) must
      // reject a text-only integration before it can flatten image input.
      const imageTransportError = imageAttachmentTransportError(provider, request.messages);
      if (imageTransportError) {
        yield { type: 'error', error: imageTransportError, errorTransient: false };
        return;
      }
      const mediaError = mediaInputAdmissionError(provider, request.messages);
      if (mediaError) {
        yield { type: 'error', error: mediaError, errorTransient: false };
        return;
      }

      // Consecutive same-model retries used for transient failures. Declared
      // outside the attempt loop so the exhausted error banner can report the
      // total attempt count honestly.
      let attempt = 0;
      // Native tool results completed in earlier attempts of this turn. On a
      // mid-turn transport failure the retried attempt resumes with these in
      // context instead of redoing finished work. Codex-family only: strict
      // API providers reject orphan `tool` messages.
      const carriedToolLedger = new Map<string, ProviderMessage>();
      const isCodexFamily = provider.name === 'codex' || provider.name === 'codex-auth';
      try {
        for (;;) {
          const attemptStartedAt = performance.now();
          let firstContentAt: number | undefined;
          let hasContent = false;
          let accTokensIn = 0;
          let accTokensOut = 0;
          let accTokensCacheExcluded = 0;
          let accTokensCacheRead: number | undefined;
          let accTokensCacheWrite: number | undefined;
          let accBillingTokensIn: number | undefined;
          let accBillingTokensOut: number | undefined;
          let accReportedCostUsd: number | undefined;
          let accBillingUsageSamples: ProviderEvent['billingUsageSamples'];
          let usageAccountId: string | undefined;
          // A yielded error event the loop chose to suppress for a same-model
          // retry (set instead of surfacing it to the caller).
          let yieldedRetriable: string | undefined;
          // A terminal retriable error already surfaced with an honest banner.
          let terminalSurfaced = false;
          // An error event already yielded to the caller this attempt. When
          // set, the empty-response fallback below stays silent so the turn
          // ends with the single real banner instead of two stacked errors.
          let surfacedError = false;
          try {
            const stream = provider.streamResponse({
              ...enforceChatProviderIsolation(provider.name, request),
              model: currentModel,
              ...(isCodexFamily && carriedToolLedger.size > 0
                ? { messages: [...request.messages, ...carriedToolLedger.values()] }
                : {}),
            });

            for await (const event of withBridgeWorkspace(request.workingDirectory, stream)) {
              if (event.type === 'error' && !request.signal?.aborted) {
                const message = typeof event.error === 'string' ? event.error : '';
                // `errorTransient` is the provider's own verdict, computed from
                // the raw failure. Text matching stays as the fallback for
                // adapters that only surface a message.
                const retriable =
                  event.errorTransient === true ||
                  (message.length > 0 && this.isRetriableProviderError(message));
                if (message && retriable) {
                  if (attempt < SAME_MODEL_MAX_RETRIES) {
                    // Transient yielded error (the Codex path: nonzero exit
                    // does not throw). Suppress it — the caller must not see
                    // an error for an attempt we are about to retry — and
                    // re-run the same model with backoff. Breaking the
                    // for-await closes the finished provider generator.
                    yieldedRetriable = message;
                    break;
                  }
                  if (
                    (provider.name === 'codex' || provider.name === 'codex-auth') &&
                    isTransientCodexFailure(message)
                  ) {
                    // Retries exhausted: a single honest banner with the
                    // attempt count instead of the raw stderr plus a duplicate
                    // empty-response error below.
                    yield {
                      type: 'error',
                      error: codexTransientExhaustedMessage(attempt + 1),
                    };
                    terminalSurfaced = true;
                    break;
                  }
                  if (attempt > 0) {
                    // Same honesty for every other provider: the user sees the
                    // provider's own reason plus how many retries already ran,
                    // instead of a bare failure that looks like a config error.
                    // Reaching here means the retry budget is spent, so `attempt`
                    // is always the number of retries already made.
                    yield {
                      type: 'error',
                      error: transientExhaustedMessage(message, attempt + 1),
                    };
                    terminalSurfaced = true;
                    break;
                  }
                }
              }
              if (this.isContentEvent(event)) {
                hasContent = true;
                firstContentAt ??= performance.now();
              }
              if (event.type === 'error') surfacedError = true;
              if (isCodexFamily && event.type === 'tool_executed' && event.toolName) {
                // Record before yielding so an aborted consumer still leaves
                // resume context for the retry. Latest result wins per tool.
                const input = typeof event.toolInput === 'string' ? event.toolInput : '';
                const output = typeof event.toolOutput === 'string' ? event.toolOutput : '';
                carriedToolLedger.set(
                  carriedToolKey(event.toolName, input),
                  toCarriedToolMessage(event.toolName, input, output, event.isError === true),
                );
                while (carriedToolLedger.size > CARRIED_TOOL_RESULTS_MAX) {
                  const oldest = carriedToolLedger.keys().next();
                  if (oldest.done) break;
                  carriedToolLedger.delete(oldest.value);
                }
              }
              if (event.type === 'usage_update') {
                if (event.reportedCostUsd !== undefined) accReportedCostUsd = event.reportedCostUsd;
                if (typeof event.tokensIn === 'number') accTokensIn = event.tokensIn;
                if (typeof event.tokensOut === 'number') accTokensOut = event.tokensOut;
                if (typeof event.tokensCache === 'number') {
                  accTokensCacheExcluded = event.tokensCache;
                }
                if (typeof event.tokensCacheRead === 'number') {
                  accTokensCacheRead = event.tokensCacheRead;
                }
                if (typeof event.tokensCacheWrite === 'number') {
                  accTokensCacheWrite = event.tokensCacheWrite;
                }
                if (typeof event.billingTokensIn === 'number') {
                  accBillingTokensIn = event.billingTokensIn;
                }
                if (typeof event.billingTokensOut === 'number') {
                  accBillingTokensOut = event.billingTokensOut;
                }
                if (event.billingUsageSamples) {
                  accBillingUsageSamples = event.billingUsageSamples;
                }
                if (event.accountId) usageAccountId = event.accountId;
              }
              yield event;
            }
          } catch (streamError: unknown) {
            if (
              attempt < SAME_MODEL_MAX_RETRIES &&
              !request.signal?.aborted &&
              this.isRetriableProviderError(streamError)
            ) {
              attempt += 1;
              const retryCause = this.recordRetryCause(provider.name, streamError);
              providerLog.warn(
                { provider: provider.name, model: currentModel, attempt, cause: retryCause },
                'Transient provider throw — retrying same model',
              );
              yield {
                type: 'retry_scheduled',
                retryAttempt: attempt,
                retryMax: SAME_MODEL_MAX_RETRIES,
                retryDelayMs: providerRetryDelayMs(attempt),
                retryReason: safeUpstreamDetail(streamError),
              };
              await this.waitForSameModelRetry(attempt, request.signal);
              continue;
            }
            throw streamError;
          }

          if (yieldedRetriable !== undefined) {
            attempt += 1;
            const retryCause = this.recordRetryCause(provider.name, yieldedRetriable);
            providerLog.warn(
              {
                provider: provider.name,
                model: currentModel,
                attempt,
                cause: retryCause,
                resumedTools: carriedToolLedger.size,
              },
              'Transient provider error — retrying same model',
            );
            yield {
              type: 'retry_scheduled',
              retryAttempt: attempt,
              retryMax: SAME_MODEL_MAX_RETRIES,
              retryDelayMs: providerRetryDelayMs(attempt),
              retryReason: safeUpstreamDetail(yieldedRetriable),
            };
            await this.waitForSameModelRetry(attempt, request.signal);
            continue;
          }

          if (terminalSurfaced) {
            this.recordFailure(provider.name);
            return;
          }

          if (hasContent) {
            const completedAt = performance.now();
            const latencyMs = Math.max(0, completedAt - attemptStartedAt);
            const ttftMs =
              firstContentAt === undefined
                ? undefined
                : Math.max(0, firstContentAt - attemptStartedAt);
            // A successful provider turn is the strongest account proof we have.
            // Local files, env vars, and CLI presence remain "detected" until the
            // provider actually accepts a request; after that, Billing and
            // Settings may truthfully show the connection as active.
            const checkedAt = Date.now();
            const providerConfig = this.providerConfigs.get(provider.name);
            const scope: ProviderVerificationScope = providerConfig?.custom
              ? 'runtime'
              : verificationScopeFor(provider.name);
            this.verificationRecords.set(provider.name, {
              state: 'verified',
              checkedAt,
              scope,
            });
            if (providerConfig) {
              providerConfig.lastVerifiedAt = checkedAt;
              providerConfig.lastVerificationScope = scope;
            }
            if (accBillingUsageSamples?.length) {
              for (const sample of accBillingUsageSamples) {
                creditRecordUsage(
                  currentModel,
                  provider.name,
                  sample.tokensIn,
                  sample.tokensOut,
                  {
                    accountId: usageAccountId,
                    sessionId: request.sessionId,
                  },
                  {
                    cacheReadTokens: sample.tokensCacheRead,
                    cacheWriteTokens: sample.tokensCacheWrite,
                    ttftMs,
                    latencyMs,
                  },
                );
              }
            } else {
              const recordedTokensIn = accBillingTokensIn ?? accTokensIn + accTokensCacheExcluded;
              const recordedTokensOut = accBillingTokensOut ?? accTokensOut;
              if (recordedTokensIn > 0 || recordedTokensOut > 0) {
                creditRecordUsage(
                  currentModel,
                  provider.name,
                  recordedTokensIn,
                  recordedTokensOut,
                  {
                    accountId: usageAccountId,
                    sessionId: request.sessionId,
                  },
                  {
                    reportedCostUsd: accReportedCostUsd,
                    cacheReadTokens: accTokensCacheRead,
                    cacheWriteTokens: accTokensCacheWrite,
                    ttftMs,
                    latencyMs,
                  },
                );
              }
            }
            this.recordSuccess(provider.name);
            return;
          }

          if (!surfacedError) {
            yield {
              type: 'error',
              error: `The model returned an empty response. The provider ${provider.name} did not stream any content before timing out or closing. Try again, switch model/provider, or split a large prompt.`,
            };
          }
          this.recordFailure(provider.name);
          return;
        }
      } catch (err: unknown) {
        const diagnostic = safeProviderDiagnostic(provider.name, 'stream', err);
        providerLog.error({ ...diagnostic, model: currentModel }, 'Provider error');
        this.recordFailure(provider.name);

        if (i === chain.length - 1) {
          if (
            (provider.name === 'codex' || provider.name === 'codex-auth') &&
            isTransientCodexFailure(err)
          ) {
            // Same-model retries exhausted on a thrown transient: same honest
            // banner as the yielded-error path. attempt counts retries used.
            yield {
              type: 'error',
              error: codexTransientExhaustedMessage(attempt + 1),
            };
            return;
          }
          yield {
            type: 'error',
            error: safeProviderFailureMessage(provider.name, diagnostic),
          };
          return;
        }
        providerLog.info('Trying next model in fallback chain');
      }
    }
  }

  private isContentEvent(event: ProviderEvent): boolean {
    return (
      event.type === 'content_delta' ||
      event.type === 'thinking_delta' ||
      event.type === 'tool_use_start'
    );
  }

  /** Abort-aware backoff between same-model retries. Shared with the auxiliary
   *  provider calls so every retry site uses one budget and one delay curve. */
  private waitForSameModelRetry(retryIndex: number, signal?: AbortSignal): Promise<void> {
    return waitForProviderRetry(retryIndex, signal);
  }

  /**
   * Validate provider credentials and retain a process-local verdict. The
   * record is updated only when probing the active config (or immediately
   * after setCredentials installs a newly verified config), so a rejected
   * replacement key cannot poison the last working provider's state.
   */
  async verifyConnection(
    name: ProviderName,
    credentials?: { apiKey?: string; authToken?: string; baseUrl?: string; deployment?: string },
    options: { runtimeCheck?: boolean } = {},
  ): Promise<ProviderVerificationResult> {
    return verifyProviderConnection(this.verificationHost(), name, credentials, options);
  }

  /** The narrow slice of registry state the verification seam reads/writes. */
  private verificationHost(): ProviderVerificationHost {
    return {
      getProviderConfig: (name) => this.providerConfigs.get(name),
      isCustomProvider: (name) => this.customProviderIds.has(name),
      markKeyInvalid: (name, error) => this.markKeyInvalid(name, error),
      disableProvider: (name) => {
        const config = this.providerConfigs.get(name);
        if (config) {
          config.disabled = true;
          this.providers.delete(name);
        }
      },
      hasBedrockEnvironment: () => this.hasBedrockEnvironment(),
      createProvider: (name, config) => this.createProvider(name, config),
      verificationRecords: this.verificationRecords,
    };
  }

  /** Set/update provider credentials. */
  async setCredentials(
    name: ProviderName,
    credentials: {
      apiKey?: string;
      authToken?: string;
      baseUrl?: string;
      deployment?: string;
      awsRegion?: string;
      awsSessionToken?: string;
      selectedModels?: string[];
      hideModelSelector?: boolean;
      contextWindow?: number;
    },
    options: { fullCheck?: boolean; preferenceOnly?: boolean; autoDetected?: boolean } = {},
  ): Promise<{ success: boolean; error?: string; credentialsRetained?: boolean }> {
    try {
      if (!this.getVisibleProviderNames().includes(name)) {
        return { success: false, error: 'Unknown provider' };
      }
      const unavailableReason = unavailableProviderReason(name);
      if (unavailableReason) return { success: false, error: unavailableReason };

      const existing = this.providerConfigs.get(name);
      const isEnvAuth = this.authModeFor(name) === 'env_auth';

      // Material the caller passed explicitly marks a user-owned connection;
      // autoDetectProviders passes nothing it did not find on the machine.
      const userSuppliedMaterial = !!(
        credentials.apiKey?.trim() ||
        credentials.authToken?.trim() ||
        credentials.baseUrl?.trim()
      );
      if (options.autoDetected !== true && userSuppliedMaterial) {
        this.autoDetectedSources.delete(name);
      }
      const nextAutoDetected =
        options.autoDetected === true
          ? true
          : userSuppliedMaterial
            ? undefined
            : existing?.autoDetected;

      // Auto-detect if blank. env_auth providers (Bedrock) never auto-bake
      // machine-level AWS credentials into the persisted config — the AWS SDK
      // resolves them from the standard credential chain at runtime. Only
      // explicit user-entered keys are stored.
      const resolvedApiKey =
        credentials.apiKey?.trim() ||
        existing?.apiKey ||
        (!isEnvAuth ? this.detectEnvKey(name) : null) ||
        undefined;
      // CLI harnesses own their credentials. A reconnect must re-read the local
      // CLI state, never ask the user to paste a token Koryphaios does not own.
      const localCliAuth = CLI_HARNESS_PROVIDERS.has(name) ? cliAutoEnableCreds(name) : null;
      const resolvedAuthToken = CLI_HARNESS_PROVIDERS.has(name)
        ? localCliAuth?.authToken
        : credentials.authToken?.trim() || existing?.authToken || undefined;
      const rawResolvedBaseUrl =
        credentials.baseUrl?.trim() || existing?.baseUrl || this.detectEnvUrl(name) || undefined;
      let resolvedBaseUrl = rawResolvedBaseUrl;
      if (rawResolvedBaseUrl && name === 'gitlab') {
        // Store the canonical API root so the settings field round-trips the
        // same value it shows, whatever shape was pasted in.
        try {
          resolvedBaseUrl = normalizeGitLabBaseUrl(rawResolvedBaseUrl);
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : 'GitLab instance URL is invalid',
          };
        }
      }
      if (existing?.custom && rawResolvedBaseUrl) {
        try {
          resolvedBaseUrl = normalizeCustomProviderBaseUrl(rawResolvedBaseUrl);
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : 'Custom provider endpoint is invalid',
          };
        }
      }
      const resolvedDeployment =
        credentials.deployment?.trim() || existing?.deployment || undefined;
      const resolvedAwsRegion = credentials.awsRegion?.trim() || existing?.awsRegion || undefined;
      const resolvedAwsSessionToken =
        credentials.awsSessionToken?.trim() || existing?.awsSessionToken || undefined;

      // Return the CLI's actionable local state rather than the generic
      // auth-only validation error when there is no existing session marker.
      if (CLI_HARNESS_PROVIDERS.has(name) && !resolvedAuthToken) {
        return this.verifyConnection(name);
      }

      const nextConnection = {
        apiKey: resolvedApiKey,
        authToken: resolvedAuthToken,
        baseUrl: resolvedBaseUrl,
        deployment: resolvedDeployment,
        awsRegion: resolvedAwsRegion,
        awsSessionToken: resolvedAwsSessionToken,
      };

      const validation = this.validateCredentials(name, nextConnection, existing);
      if (!validation.success) return validation;

      const connectionChanged =
        existing?.apiKey !== nextConnection.apiKey ||
        existing?.authToken !== nextConnection.authToken ||
        existing?.baseUrl !== nextConnection.baseUrl ||
        existing?.deployment !== nextConnection.deployment ||
        existing?.awsRegion !== nextConnection.awsRegion ||
        existing?.awsSessionToken !== nextConnection.awsSessionToken;
      let acceptedState: ProviderConnectionState =
        this.verificationRecords.get(name)?.state ?? 'unknown';
      let acceptedScope: ProviderVerificationScope | undefined =
        this.verificationRecords.get(name)?.scope;

      // A CLI may have moved off PATH or lost its local login material since
      // its marker was saved. Re-evaluate that detection on every reconnect;
      // only a supported account probe may produce a verified state.
      // Re-probe only when connection material changed. CLI harnesses own
      // their credentials externally, so reconnects always re-read local CLI
      // state. Re-probing unchanged credentials adds no information — and for
      // custom endpoints (which can never exceed 'detected') the old
      // `state !== 'verified'` clause re-probed on EVERY save, so a
      // preference-only save (e.g. Manage Models) was rejected whenever the
      // endpoint hiccuped and the failure poisoned the stored record.
      //
      // `fullCheck` is the one exception: it is how "Run safe check" and an
      // explicit connect ask for a re-probe of *unchanged* stored credentials.
      // Without it that button was a no-op for API-key providers — it re-saved
      // the previous verdict, so a provider stuck on 'failed' stayed failed
      // forever no matter how many times the user clicked it.
      if (
        !options.preferenceOnly &&
        (connectionChanged ||
          existing?.disabled ||
          CLI_HARNESS_PROVIDERS.has(name) ||
          options.fullCheck)
      ) {
        const verification = await this.verifyConnection(name, nextConnection, {
          runtimeCheck: options.fullCheck === true,
        });
        if (!verification.success) {
          // Retain only an explicitly submitted API key for an inactive provider.
          // Never overwrite a working connection on failed rotation, or persist
          // ambient/CLI credentials. The authenticated route owns disk writes;
          // registry tests and transient registries must not mutate real stores.
          if (
            !credentials.apiKey?.trim() ||
            (existing && !existing.disabled) ||
            !['api_key', 'api_key_or_auth'].includes(this.authModeFor(name))
          )
            return verification;
          const failedConfig: ProviderConfig = {
            ...existing,
            name,
            apiKey: resolvedApiKey,
            authToken: resolvedAuthToken,
            baseUrl: resolvedBaseUrl,
            deployment: resolvedDeployment,
            awsRegion: resolvedAwsRegion,
            awsSessionToken: resolvedAwsSessionToken,
            autoDetected: nextAutoDetected,
            lastVerifiedAt: undefined,
            lastVerificationScope: undefined,
            lastVerificationState: undefined,
            disabled: true,
          };
          this.providerConfigs.set(name, failedConfig);
          this.providers.delete(name);
          return { ...verification, credentialsRetained: true };
        }
        acceptedState = verification.state ?? 'verified';
        acceptedScope = verification.scope ?? verificationScopeFor(name);
      }

      // Remember catalog/endpoint confirmation across restarts so custom
      // providers don't demote themselves to unconfigured on every boot.
      const confirmedState = acceptedState === 'verified' || acceptedState === 'detected';
      const verifiedAt = confirmedState
        ? Date.now()
        : connectionChanged
          ? undefined
          : existing?.lastVerifiedAt;
      const verificationScope = confirmedState
        ? (acceptedScope ?? verificationScopeFor(name))
        : connectionChanged
          ? undefined
          : existing?.lastVerificationScope;
      const verificationState: ProviderConfig['lastVerificationState'] = confirmedState
        ? acceptedState === 'detected'
          ? 'detected'
          : 'verified'
        : connectionChanged
          ? undefined
          : existing?.lastVerificationState;
      const providerConfig: ProviderConfig = {
        ...existing,
        name,
        apiKey: resolvedApiKey,
        authToken: resolvedAuthToken,
        baseUrl: resolvedBaseUrl,
        deployment: resolvedDeployment,
        awsRegion: resolvedAwsRegion,
        awsSessionToken: resolvedAwsSessionToken,
        selectedModels: credentials.selectedModels ?? existing?.selectedModels,
        hideModelSelector: credentials.hideModelSelector ?? existing?.hideModelSelector,
        contextWindow:
          credentials.contextWindow === 0
            ? undefined // restore the maximum tier
            : typeof credentials.contextWindow === 'number' &&
                Number.isSafeInteger(credentials.contextWindow) &&
                credentials.contextWindow > 0
              ? credentials.contextWindow
              : existing?.contextWindow,
        lastVerifiedAt: verifiedAt,
        lastVerificationScope: verificationScope,
        lastVerificationState: verificationState,
        autoDetected: nextAutoDetected,
        disabled: false, // Explicitly enable on setCredentials
        headers: existing?.headers,
      };

      this.providerConfigs.set(name, providerConfig);

      // A preference-only save (Manage Models, context window, selector
      // visibility) cannot change transport, so it must keep the live adapter.
      // Rebuilding one produced a fresh instance with an empty catalog while the
      // deliberate no-refresh rule skipped discovery, so the card showed "No
      // models were reported" until a manual refresh. Mutating the existing
      // config keeps context-window readers current without discarding the
      // catalog.
      const provider = options.preferenceOnly
        ? (this.providers.get(name) ?? this.createProvider(name, providerConfig))
        : this.createProvider(name, providerConfig);
      if (provider && options.preferenceOnly) Object.assign(provider.config, providerConfig);
      if (provider) {
        // A preference-only update (Manage Models) must not re-run catalog
        // discovery. The selection is already based on the catalog displayed
        // in the dialog, and CLI-backed discovery can take long enough to make
        // Done appear unresponsive. Normal connects still warm the catalog so
        // the picker is populated immediately; background/manual refreshes
        // handle later catalog changes.
        if (!options.preferenceOnly) {
          // Wait for the live model catalog on explicit connect so the model
          // picker shows the provider's real models immediately — no restart
          // needed. Previously only Codex awaited here (and without forcing a
          // refresh), so every other provider returned success with an empty
          // catalog while background discovery was still in flight, and the
          // frontend's immediate status reload rendered zero models. Guarded by
          // a timeout so a slow catalog can never hang connect: verification
          // already passed, and the background refresh keeps going.
          const catalogRefresh = provider.refreshModels?.(true);
          if (catalogRefresh && typeof (catalogRefresh as Promise<unknown>).then === 'function') {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                catalogRefresh as Promise<unknown>,
                new Promise((resolve) => {
                  timer = setTimeout(resolve, CONNECT_CATALOG_TIMEOUT_MS);
                }),
              ]);
            } catch (err: unknown) {
              providerLog.debug(
                { provider: name, err: err instanceof Error ? err.message : String(err) },
                'Connect-time model catalog refresh failed; background discovery continues',
              );
            } finally {
              if (timer) clearTimeout(timer);
            }
          }
        }
        this.providers.set(name, provider);
        this.circuitStates.delete(name); // Reset circuit breaker
        this.clearKeyInvalid(name); // New key may be valid
        this.verificationRecords.set(name, {
          state: acceptedState,
          checkedAt: verifiedAt ?? Date.now(),
          scope: acceptedScope ?? verificationScope ?? verificationScopeFor(name),
        });
        if (options.autoDetected !== true) this.userDisconnected.delete(name);
        providerLog.info({ provider: name }, 'Provider configured');
        return { success: true };
      }
      if (DEDICATED_CAPABILITY_PROVIDER_NAMES.has(name)) {
        this.clearKeyInvalid(name);
        this.verificationRecords.set(name, {
          state: acceptedState,
          checkedAt: verifiedAt ?? Date.now(),
          scope: acceptedScope ?? verificationScope ?? verificationScopeFor(name),
        });
        if (options.autoDetected !== true) this.userDisconnected.delete(name);
        providerLog.info({ provider: name }, 'Dedicated capability provider configured');
        return { success: true };
      }
      return { success: false, error: 'Failed to initialize provider' };
    } catch (err: unknown) {
      return { success: false, error: 'Provider configuration could not be initialized.' };
    }
  }

  private validateCredentials(
    name: ProviderName,
    credentials: {
      apiKey?: string;
      authToken?: string;
      baseUrl?: string;
      deployment?: string;
    },
    existing?: ProviderConfig,
  ): { success: boolean; error?: string } {
    const authMode = this.authModeFor(name);
    const apiKey = credentials.apiKey?.trim();
    const authToken = credentials.authToken?.trim();
    const baseUrl = credentials.baseUrl?.trim();
    const deployment = credentials.deployment?.trim() || existing?.deployment?.trim();

    // Custom providers only require a base URL; the API key is optional.
    if (existing?.custom || this.customProviderIds.has(name)) {
      if (!baseUrl && !existing?.baseUrl) {
        return { success: false, error: 'Custom provider requires a base URL' };
      }
      return { success: true };
    }

    if (authMode === 'auth_only' && apiKey) {
      return {
        success: false,
        error: `${name} uses account auth only and does not accept API keys`,
      };
    }

    if (authMode === 'auth_only') {
      const hasAuth = !!(authToken || existing?.authToken);
      // Managed local runtimes own their auth: the desktop app / app-server
      // holds the login, so "Connect" is a detection step, never a token
      // entry. Only genuinely token-based auth_only providers require one.
      if (!hasAuth && !MANAGED_CLI_PROVIDERS.has(name)) {
        return { success: false, error: 'authToken is required' };
      }
    }

    if (authMode === 'api_key' && !apiKey) {
      return { success: false, error: 'apiKey is required' };
    }

    if (authMode === 'api_key_or_auth' && !apiKey && !authToken) {
      return { success: false, error: 'Provide apiKey or authToken' };
    }

    if (name === 'azure' && apiKey && authToken) {
      return {
        success: false,
        error:
          'Azure OpenAI accepts either an API key or a Microsoft Entra bearer token, not both. Disconnect the existing credential before switching auth modes.',
      };
    }

    if (authMode === 'env_auth') {
      const envReady = this.hasBedrockEnvironment();
      // Bedrock accepts explicit AWS credentials entered in Settings as an
      // alternative to a system-wide credential source (env vars / AWS CLI).
      const explicitAwsCreds = name === 'bedrock' && !!(apiKey && authToken);
      if (!envReady && !explicitAwsCreds)
        return {
          success: false,
          error: `${name} environment credentials not detected. Enter an AWS access key ID and secret access key, or configure the AWS CLI.`,
        };
    }

    if (authMode === 'base_url_only' && !baseUrl) {
      // Some local providers have defaults
      if (name === 'llamacpp' || name === 'lmstudio' || name === 'ollama') return { success: true };
      return { success: false, error: 'baseUrl is required' };
    }

    if ((name === 'azure' || name === 'azurecognitive') && !deployment) {
      return {
        success: false,
        error: `${name} requires the explicit Azure deployment name; base model ids cannot be used as deployments`,
      };
    }

    if (name === 'sapai' && !deployment) {
      return {
        success: false,
        error: 'SAP AI Core requires an explicit running deployment ID',
      };
    }

    if (name === 'gitlab' && baseUrl) {
      // Reject a malformed instance URL at save time: a typo here otherwise
      // surfaces much later as a 404 that reads like "no Duo access".
      try {
        normalizeGitLabBaseUrl(baseUrl);
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'GitLab instance URL is invalid',
        };
      }
    }

    return { success: true };
  }

  /** Force-refresh a provider instance from current stored config. */
  refreshProvider(name: ProviderName): { success: boolean; error?: string } {
    const config = this.providerConfigs.get(name);
    if (!config) return { success: false, error: 'Provider config not found' };
    try {
      const provider = this.createProvider(name, config);
      if (!provider) return { success: false, error: 'Failed to initialize provider' };
      this.providers.set(name, provider);
      this.circuitStates.delete(name); // Reset circuit breaker on refresh
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: 'Provider refresh could not be initialized.' };
    }
  }

  /** Remove a provider's API key. */
  removeApiKey(name: ProviderName): void {
    const config = this.providerConfigs.get(name);
    if (config) {
      config.apiKey = undefined;
      config.authToken = undefined;
      config.autoDetected = undefined;
      config.lastVerifiedAt = undefined;
      config.lastVerificationScope = undefined;
      config.lastVerificationState = undefined;
      config.disabled = true;
      this.providerConfigs.set(name, config);
    }
    this.providers.delete(name);
    this.circuitStates.delete(name);
    this.verificationRecords.delete(name);
    // Disconnect is user intent: autodetect must not silently reconnect the
    // same material later in this session.
    this.userDisconnected.add(name);
    this.autoDetectedSources.delete(name);
    providerLog.info({ provider: name }, 'Provider disconnected');
  }

  /** Get the env var name expected for a provider. */
  getExpectedEnvVar(
    name: ProviderName,
    kind: 'apiKey' | 'authToken' | 'baseUrl' = 'apiKey',
  ): string {
    if (kind === 'authToken') {
      return ENV_AUTH_TOKEN_MAP[name]?.[0] ?? `${name.toUpperCase()}_AUTH_TOKEN`;
    }
    if (kind === 'baseUrl') {
      return ENV_URL_MAP[name] ?? `${name.toUpperCase()}_BASE_URL`;
    }
    return ENV_API_KEY_MAP[name]?.[0] ?? `${name.toUpperCase()}_API_KEY`;
  }

  // ─── Private: Initialize all providers ──────────────────────────────────

  private initializeAll() {
    for (const name of Object.keys(PROVIDER_AUTH_MODE) as ProviderName[]) {
      const providerConfig = this.buildProviderConfig(name);
      this.providerConfigs.set(name, providerConfig);

      // A disabled provider is configuration metadata, not a runnable adapter.
      // Several CLI adapters discover accounts or launch model probes from their
      // constructor/listModels path, so constructing them here would bypass both
      // the user's Disconnect choice and KORY_DISABLE_CLI_AUTODETECT.
      if (providerConfig.disabled) continue;
      restoreVerificationRecord(this.verificationRecords, name, providerConfig);

      try {
        const provider = this.createProvider(name, providerConfig);
        if (provider) this.providers.set(name, provider);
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
        this.registerAcpAgentProvider(def, verdicts[def.id]);
      }
    } catch (error) {
      providerLog.error(
        { errorType: error instanceof Error ? error.name : typeof error },
        'Failed to restore ACP agent providers',
      );
    }

    // Restore user-defined custom providers persisted in the config.
    for (const [id, pc] of Object.entries(this.config?.providers ?? {})) {
      if (!pc?.custom || PROVIDER_AUTH_MODE[id as ProviderName]) continue;
      this.customProviderIds.add(id as ProviderName);
      const providerConfig = this.buildProviderConfig(id as ProviderName);
      this.providerConfigs.set(id, providerConfig);
      if (providerConfig.disabled) continue;
      restoreVerificationRecord(this.verificationRecords, id as ProviderName, providerConfig);
      try {
        const provider = this.createProvider(id as ProviderName, providerConfig);
        if (provider) this.providers.set(id, provider);
      } catch (error) {
        providerLog.error(
          safeProviderDiagnostic(id, 'configuration', error),
          'Failed to initialize custom provider',
        );
      }
    }

    // Proactively warm only explicitly enabled adapters. Disabled adapters are
    // deliberately absent from this.providers, so startup cannot spawn a CLI or
    // contact an endpoint the user did not enable.
    for (const provider of this.providers.values()) {
      try {
        provider.listModels();
      } catch (error) {
        providerLog.debug(
          safeProviderDiagnostic(provider.name, 'configuration', error),
          'Startup model-list warm-up failed',
        );
      }
    }

    this.logProviderStatus();
  }

  /**
   * Auto-enable providers backed by an agent CLI the user already has installed +
   * logged in on this machine (Claude Code, Codex, Grok Build) — so they
   * "just work" with no manual Connect step. A logged-in CLI is clear user intent,
   * unlike a stray environment variable (which we still don't auto-auth). Returns the
   * credentials to inject, or null when there's nothing to auto-enable.
   * Opt out entirely with KORY_DISABLE_CLI_AUTODETECT=1.
   */
  private buildProviderConfig(name: ProviderName): ProviderConfig {
    const userConfig = this.config?.providers?.[name];

    // Default to disabled so startup never "auto-auths" from environment variables.
    // Env/local connection material found on this machine is connected asynchronously by
    // autoDetectProviders, and only after that provider's real verification probe succeeds.
    // Explicit opt-in (via UI "Connect" or config) is otherwise required — EXCEPT for providers
    // backed by an agent CLI the user has installed + logged in, which we treat as intent and
    // auto-enable (Claude Code, Codex, Grok Build). Opt out with KORY_DISABLE_CLI_AUTODETECT=1.
    const defaultDisabled = true;
    const autoCli = userConfig?.disabled === true ? null : cliAutoEnableCreds(name);
    const hasStoredCredential = !!(
      userConfig?.apiKey?.trim() ||
      userConfig?.authToken?.trim() ||
      userConfig?.baseUrl?.trim() ||
      userConfig?.deployment?.trim() ||
      userConfig?.awsRegion?.trim() ||
      userConfig?.lastVerifiedAt
    );
    const isDisabled =
      userConfig?.disabled ?? (hasStoredCredential ? false : autoCli ? false : defaultDisabled);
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
        (isDisabled ? undefined : this.detectEnvKey(name)) ??
        undefined,
      authToken:
        userConfig?.authToken ??
        autoCli?.authToken ??
        (isDisabled ? undefined : this.detectEnvAuthToken(name)) ??
        undefined,
      // One canonical default reaches both runtime construction and the
      // synthetic request-shape suite. Explicit user/env URLs still win.
      baseUrl: userBaseUrl ?? this.detectEnvUrl(name) ?? providerDefaultBaseUrl(name) ?? undefined,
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

  private hasValidAuth(name: ProviderName, config: ProviderConfig): boolean {
    if (config.custom) return !!config.baseUrl;
    const authMode = this.authModeFor(name);
    const hasApi = !!config.apiKey;
    const hasAuth = !!config.authToken;
    const hasUrl = !!config.baseUrl;

    const hasAnyAuth =
      (authMode === 'api_key' && hasApi) ||
      (authMode === 'auth_only' && hasAuth) ||
      (authMode === 'api_key_or_auth' && (hasApi || hasAuth)) ||
      (authMode === 'env_auth' && (this.hasBedrockEnvironment() || (hasApi && hasAuth))) ||
      (authMode === 'base_url_only' && (hasUrl || name === 'lmstudio' || name === 'llamacpp'));

    if (hasAnyAuth) return true;

    // Provider has no auth — it will fail at runtime when called
    return false;
  }

  private createProvider(name: ProviderName, config: ProviderConfig): Provider | null {
    // Non-chat APIs never inherit OpenAI-compatible chat by URL coincidence.
    if (UNSUPPORTED_CHAT_PROVIDER_NAMES.has(name)) return null;

    // User-registered ACP agents. The provider holds no endpoint; it spawns the
    // registered command per turn with the agent's own env secrets.
    if (isAcpProviderName(String(name))) {
      return config.acpAgent ? new AcpAgentProvider(config) : null;
    }

    // User-defined custom providers (OpenAI/Anthropic/Gemini-compatible BYO endpoints).
    if (config.custom || this.customProviderIds.has(name)) {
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

  private detectEnvKey(name: ProviderName): string | null {
    return envVarMaterial(name, 'apiKey')?.value ?? null;
  }

  private detectEnvAuthToken(name: ProviderName): string | null {
    return envVarMaterial(name, 'authToken')?.value ?? null;
  }

  /** Resolve envelope-encrypted credentials after encryption is initialized. */
  async initializeEncryptedCredentials(): Promise<void> {
    if (!isUsingSecureEncryption()) return;
    for (const name of Object.keys(PROVIDER_AUTH_MODE) as ProviderName[]) {
      const config = this.providerConfigs.get(name);
      if (!config || config.disabled) continue;
      let apiKey = config.apiKey;
      let authToken = config.authToken;
      for (const envVar of ENV_API_KEY_MAP[name] ?? []) {
        const val = process.env[envVar];
        if (val?.startsWith('env:')) {
          try {
            apiKey = await secureDecrypt(val);
            break;
          } catch (err: unknown) {
            serverLog.debug(
              { err: err instanceof Error ? err.message : String(err) },
              'Failed to decrypt stored API key',
            );
            providerLog.warn({ provider: name, envVar }, 'Failed to decrypt stored API key');
          }
        }
      }
      for (const envVar of ENV_AUTH_TOKEN_MAP[name] ?? []) {
        const val = process.env[envVar];
        if (val?.startsWith('env:')) {
          try {
            authToken = await secureDecrypt(val);
            break;
          } catch (err: unknown) {
            serverLog.debug(
              { err: err instanceof Error ? err.message : String(err) },
              'Failed to decrypt stored auth token',
            );
            providerLog.warn({ provider: name, envVar }, 'Failed to decrypt stored auth token');
          }
        }
      }
      if (apiKey !== config.apiKey || authToken !== config.authToken) {
        const updated = { ...config, apiKey, authToken };
        this.providerConfigs.set(name, updated);
        const provider = updated.disabled ? null : this.createProvider(name, updated);
        if (provider) this.providers.set(name, provider);
      }
    }
  }

  private detectEnvUrl(name: ProviderName): string | null {
    const envVar = ENV_URL_MAP[name];
    if (envVar) return process.env[envVar] ?? null;
    return null;
  }

  private hasBedrockEnvironment(): boolean {
    // Environment variables, ~/.aws/credentials, or ~/.aws/config profiles.
    return hasAwsCredentialSource();
  }

  private logProviderStatus() {
    const available = this.getAvailable();
    const names = available.map((p) => p.name);
    providerLog.info({ providers: names }, 'Providers ready');

    if (names.length === 0) {
      providerLog.warn('No providers configured - set API keys in .env');
    }
  }

  /** Identify if an error is a quota/rate limit error that should trigger a reroute. */
  isQuotaError(error: unknown): boolean {
    const msg = String(
      (error as { message?: string } | undefined)?.message || error || '',
    ).toLowerCase();
    const isQuota =
      msg.includes('quota') ||
      msg.includes('rate limit') ||
      msg.includes('429') ||
      msg.includes('insufficient_quota') ||
      msg.includes('credit balance');
    return isQuota;
  }

  /**
   * Identify transient provider errors (5xx / timeouts / in-stream server error
   * frames) that should be retried on the same model, or fall through to a
   * fallback provider, instead of failing closed. 4xx auth errors
   * (401/403/invalid key) stay fail-closed. The policy lives in
   * `provider-retry` so auxiliary calls share it.
   */
  isRetriableProviderError(error: unknown): boolean {
    return isRetriableProviderFailure(error);
  }

  /**
   * Dry-run connectivity test for a provider. Sends minimal-cost request (e.g. model list).
   * Returns 200 OK or specific "Out of Credits" vs timeout/refused. Never logs raw API keys.
   */
  async testConnection(name: ProviderName): Promise<{
    ok: boolean;
    status?: number;
    error?: string;
    outOfCredits?: boolean;
  }> {
    const result = await this.verifyConnection(name);
    if (result.success && (result.state ?? 'verified') === 'verified') {
      return { ok: true, status: 200 };
    }
    if (result.success) {
      return {
        ok: false,
        error:
          'Local setup material was detected, but this provider has no supported read-only account or deployment probe. Access remains unverified until runtime.',
      };
    }
    const err = (result.error ?? '').toLowerCase();
    const outOfCredits =
      err.includes('quota') ||
      err.includes('credit') ||
      err.includes('insufficient') ||
      err.includes('out of credits');
    return { ok: false, error: result.error, outOfCredits };
  }

  /** Persist invalid key state (401). No-op if DB not initialized. */
  private markKeyInvalid(name: ProviderName, lastError: string): void {
    try {
      const { getDb } = require('../db');
      getDb()
        .prepare(
          'INSERT OR REPLACE INTO provider_key_invalid (provider, invalid_since, last_error) VALUES (?, ?, ?)',
        )
        .run(name, Date.now(), lastError);
      const config = this.providerConfigs.get(name);
      providerLog.warn(
        { provider: name, keyMask: maskApiKey(config?.apiKey ?? config?.authToken) },
        'API key marked invalid (401); update key in settings',
      );
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to mark key invalid (DB not initialized)',
      );
      // DB not initialized (e.g. tests)
    }
  }

  /** Clear invalid key state (e.g. after user updates key). */
  clearKeyInvalid(name: ProviderName): void {
    try {
      const { getDb } = require('../db');
      getDb().run('DELETE FROM provider_key_invalid WHERE provider = ?', name);
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to clear invalid key state (DB not initialized)',
      );
      // DB not initialized
    }
  }

  /** Check if provider was previously marked invalid. */
  private isKeyMarkedInvalid(name: ProviderName): boolean {
    try {
      const { getDb } = require('../db');
      const row = getDb()
        .query('SELECT provider FROM provider_key_invalid WHERE provider = ?')
        .get(name) as { provider?: string } | undefined;
      return !!row;
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to check invalid key state, assuming not invalid',
      );
      return false;
    }
  }

}

export { ProviderRegistry };
