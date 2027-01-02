// Clean Provider Registry - Only real providers with proper circuit breaker

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ModelCatalogMemory } from './model-catalog-memory';
import type {
  ProviderAuthMode,
  ProviderConfig,
  ProviderName,
  KoryphaiosConfig,
} from '@koryphaios/shared';

import { providerLog, serverLog } from '../logger';
import { maskApiKey } from './api-endpoints';
import type {
  CircuitState,
  ProviderRefreshResult,
  ProviderVerificationRecord,
  ProviderVerificationResult,
  ProviderVerificationScope,
} from './provider-registry-types';
export type { ProviderRefreshResult } from './provider-registry-types';
// gateModelParametersToForwarded lives in provider-status; re-exported so
// existing import sites and tests keep working against the registry path.
export { gateModelParametersToForwarded } from './provider-status';
import {
  verificationScopeFor,
  verifyProviderConnection,
  type ProviderVerificationHost,
} from './provider-verification';
import {
  buildProviderConfig,
  createProviderInstance,
  initializeProviderRegistry,
  type ProviderInitHost,
} from './provider-factory';
import {
  initializeEncryptedProviderCredentials,
  removeProviderApiKey,
  setProviderCredentials,
  type ProviderCredentialHost,
} from './provider-credentials';
import { assembleProviderStatus, type ProviderStatusHost } from './provider-status';
import type { ProviderStatusEntry } from './provider-registry-types';
import {
  refreshModelCatalog,
  refreshModelCatalogsInternal,
  refreshProviderAndVerify,
  refreshProviderInstance,
  listModelCatalogRefreshTargets,
  type ProviderRefreshHost,
} from './provider-refresh';
import {
  clearRemoteProviders,
  registerAcpAgentProvider,
  registerCustomProvider,
  registerRemoteProvider,
  removeAcpAgentProvider,
  removeCustomProvider,
  setCustomProviderIcon,
  type ProviderRegistrationHost,
} from './provider-registration';
import {
  findProviderForModel,
  allowsExplicitAccountModel,
  getFirstAvailableRouting,
  isTrustedForRouting,
  resolveProvider,
  type ProviderRoutingHost,
} from './provider-routing';

import { imageAttachmentTransportError } from './attachment-admission';
import { mediaInputAdmissionError } from './media-input';
import {
  codexTransientExhaustedMessage,
  isCodexTurnTokenFailure,
  isTransientCodexFailure,
} from './codex-cli';
import { hasAwsCredentialSource, scanAwsCredentialSources } from './aws-credential-scan';
import { discoverFreebuffAccounts } from './auth-utils';
import { type AcpAgentDefinition } from './acp/agent-definitions';
import { type AcpProbeVerdict } from './acp/agent-store';
import { cliAutoEnableCreds } from './cli-detection';
import { resolveCliAccountById } from './cli-accounts';
import { createKimiCodeCliMarker } from './kimicode-auth';
import { getStoredAccountBundle, supportsManagedCliAccounts } from './provider-accounts';
import {
  CLI_HARNESS_PROVIDERS,
  MANAGED_CLI_PROVIDERS,
  UNSUPPORTED_CHAT_PROVIDER_NAMES,
  DEDICATED_CAPABILITY_PROVIDER_NAMES,
  unavailableProviderReason,
} from './provider-taxonomy';

// The taxonomy sets live in `provider-taxonomy.ts`; re-exported so existing
// import sites and tests keep working against the historical registry path.
export { UNSUPPORTED_CHAT_PROVIDER_NAMES, DEDICATED_CAPABILITY_PROVIDER_NAMES };
import {
  registerLiveModelResolver,
  type StreamRequest,
  type ProviderEvent,
  type ProviderMessage,
  type ExplicitProviderAccountRoute,
  type Provider,
} from './types';
import { CapabilityRegistry } from './CapabilityRegistry';
import { recordUsage as creditRecordUsage } from '../credit-accountant';
import { ENV_API_KEY_MAP, ENV_URL_MAP, ENV_AUTH_TOKEN_MAP, PROVIDER_AUTH_MODE } from './constants';
import {
  classifyProviderDiagnostic,
  safeProviderDiagnostic,
  safeProviderFailureMessage,
  safeUpstreamDetail,
  transientExhaustedMessage,
} from './provider-diagnostics';
import {
  isRetriableProviderFailure,
  ProviderReplayBlocked,
  shouldRetryProviderEvent,
  providerRetryDelayMs,
  SAME_MODEL_MAX_RETRIES,
  waitForProviderRetry,
  CARRIED_TOOL_RESULTS_MAX,
  carriedToolKey,
  toCarriedToolMessage,
} from './provider-retry';
import { getCatalogRefreshScheduler } from './catalog-refresh';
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
import { rememberProviderOutcome } from '../billing/provider-memory';
import { isConnectedBillingProvider } from '../billing/connected-provider';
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

/** First-token latency above which a turn is worth explaining in the log. */
const SLOW_FIRST_TOKEN_MS = 8_000;

/** Rough size of what a turn sends, without serializing a huge history twice. */
function approximatePromptChars(request: StreamRequest): number {
  let chars = request.systemPrompt?.length ?? 0;
  for (const message of request.messages) {
    const content = (message as { content?: unknown }).content;
    chars += typeof content === 'string' ? content.length : JSON.stringify(content ?? '').length;
  }
  return chars;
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

  private readonly catalogMemory = new ModelCatalogMemory(
    process.env.KORYPHAIOS_DATA_DIR?.trim() && process.env.NODE_ENV !== 'test'
      ? join(process.env.KORYPHAIOS_DATA_DIR.trim(), 'provider-model-cache.json')
      : undefined,
  );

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

  /** Active billing accounts without getStatus()'s catalog or discovery work.
   * Never return the local machine's accounts in a device-scoped turn. */
  getBillingConfigs(): Record<string, ProviderConfig> {
    if (currentProviderExecutionScope()) return {};
    const configs: Record<string, ProviderConfig> = {};
    for (const [name, config] of this.providerConfigs) {
      const record = this.verificationRecords.get(name);
      if (config.disabled || !record || name === 'gemini') continue;
      if (
        isConnectedBillingProvider({
          name,
          connectionState: record.state,
          verificationScope: record.scope,
        })
      ) {
        configs[name] = { ...config };
      }
    }
    return configs;
  }

  /** Get a specific provider by name. */
  get(name: ProviderName): Provider | undefined {
    if (name === 'github-models') return undefined;
    const scope = currentProviderExecutionScope();
    if (scope) return scope.providers.get(name);
    return this.providers.get(name);
  }

  /** Get adapters with enough local configuration to attempt work. */
  getAvailable(): Provider[] {
    return [...(currentProviderExecutionScope()?.providers ?? this.providers).values()].filter(
      (p) => p.name !== 'github-models' && p.isAvailable(),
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

  /** Record a failure for circuit breaker. An authentication failure also
   *  drops the provider's verified routing trust: a credential that was
   *  accepted once and is now rejected upstream (expired CLI login, revoked
   *  token) must stop outranking verified providers in Auto routing until a
   *  real success re-earns the record. */
  private recordFailure(name: ProviderName, failureText?: string): void {
    if (failureText && classifyProviderDiagnostic(failureText) === 'authentication') {
      this.verificationRecords.delete(name);
    }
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
      provider === 'codex'
        ? isCodexTurnTokenFailure(message)
          ? 'turn-token-stale-binding'
          : 'transient'
        : 'transient';
    const key = `${provider}:${cause}`;
    this.retryCauseCounts.set(key, (this.retryCauseCounts.get(key) ?? 0) + 1);
    return cause;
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
      const liveAvailable = this.providers.get(name)?.isAvailable() ?? false;
      if (
        !config.disabled &&
        (!verification || !liveAvailable || (force && verification.state !== 'verified'))
      ) {
        names.add(name);
      }
    }
    let verificationChanged = false;
    this.cliAutoConnectInFlight = Promise.all(
      [...names].map(async (name) => {
        // Only an explicit Disconnect survives a restart as user intent; a
        // default `disabled: true` written by a config sync must not keep a
        // logged-in CLI provider (e.g. Freebuff) inert forever.
        if (this.config?.providers?.[name]?.disabledByUser === true) return;
        if (this.userDisconnected.has(name)) return;
        const providerConfig = this.providerConfigs.get(name);
        if (providerConfig?.disabled) {
          if (!CLI_HARNESS_PROVIDERS.has(name) || !cliAutoEnableCreds(name)) return;
          const result = await this.setCredentials(name, {});
          verificationChanged ||= result.success;
          return;
        }
        const liveProvider = this.providers.get(name);
        if (
          this.verificationRecords.get(name)?.state === 'verified' &&
          liveProvider?.isAvailable()
        ) {
          return;
        }
        const before = providerConfig?.lastVerifiedAt;
        const verifyResult = await this.verifyConnection(name);
        if (verifyResult.success && name === 'freebuff') {
          await this.providers.get('freebuff')?.refreshModels?.();
        }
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
  getStatus(options: { refreshModels?: boolean } = {}): ProviderStatusEntry[] {
    return assembleProviderStatus(this.statusHost(), options);
  }

  /** The narrow slice of registry state the status seam reads. */
  private statusHost(): ProviderStatusHost {
    return {
      providers: this.providers,
      providerConfigs: this.providerConfigs,
      verificationRecords: this.verificationRecords,
      customProviderIds: this.customProviderIds,
      acpAgentIds: this.acpAgentIds,
      autoDetectedSources: this.autoDetectedSources,
      visibleProviderNames: () => this.getVisibleProviderNames(),
      authModeFor: (name) => this.authModeFor(name),
      isCircuitOpen: (name) => this.isCircuitOpen(name),
      hasBedrockEnvironment: () => this.hasBedrockEnvironment(),
      catalogMemory: this.catalogMemory,
    };
  }

  /** Refresh model catalogs for enabled providers that expose a refresh hook. */
  async refreshModelCatalogs(): Promise<void> {
    if (this.modelCatalogRefreshInFlight) return this.modelCatalogRefreshInFlight;

    this.modelCatalogRefreshInFlight = refreshModelCatalogsInternal(this.refreshHost()).finally(
      () => {
        this.modelCatalogRefreshInFlight = null;
      },
    );
    return this.modelCatalogRefreshInFlight;
  }

  /** The narrow slice of registry state the refresh seam reads/writes. */
  private refreshHost(): ProviderRefreshHost {
    return {
      providers: this.providers,
      providerConfigs: this.providerConfigs,
      customProviderIds: this.customProviderIds,
      verificationRecords: this.verificationRecords,
      circuitStates: this.circuitStates,
      providerRefreshInFlight: this.providerRefreshInFlight,
      providerRefreshLastAt: this.providerRefreshLastAt,
      visibleProviderNames: () => this.getVisibleProviderNames(),
      isCircuitOpen: (name) => this.isCircuitOpen(name),
      createProvider: (name, config) => this.createProvider(name, config),
      clearKeyInvalid: (name) => this.clearKeyInvalid(name),
      verifyConnection: (name, credentials, options) =>
        this.verifyConnection(name, credentials, options),
      getStatus: () => this.getStatus(),
    };
  }

  /**
   * Providers a background catalog refresh may poll: enabled, runnable, and
   * actually exposing a discovery hook. Providers with no `refreshModels` hook
   * serve a fixed list and must never appear here.
   */
  listModelCatalogRefreshTargets(): Provider[] {
    return listModelCatalogRefreshTargets(this.refreshHost());
  }

  /**
   * Refresh one provider's model catalog. Single-provider counterpart to
   * `refreshModelCatalogs`, used by the adaptive background scheduler so each
   * provider can run on its own cadence. Failures stay non-fatal.
   */
  async refreshModelCatalog(name: ProviderName): Promise<void> {
    return refreshModelCatalog(this.refreshHost(), name);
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
    options: import('./provider-refresh').ProviderRefreshOptions = {},
  ): Promise<ProviderRefreshResult> {
    return refreshProviderAndVerify(this.refreshHost(), name, options);
  }

  /** All provider types that can be added (for "Add provider" UI). Not filtered by auth. */
  getAvailableProviderTypes(): Array<{ name: ProviderName; authMode: ProviderAuthMode }> {
    return this.getVisibleProviderNames().map((name) => ({
      name,
      authMode: this.authModeFor(name),
    }));
  }

  /** The narrow slice of registry state the registration seam reads/writes. */
  private registrationHost(): ProviderRegistrationHost {
    return {
      providerConfigs: this.providerConfigs,
      providers: this.providers,
      circuitStates: this.circuitStates,
      verificationRecords: this.verificationRecords,
      customProviderIds: this.customProviderIds,
      acpAgentIds: this.acpAgentIds,
      createProvider: (name, config) => this.createProvider(name, config),
    };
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
    return registerCustomProvider(this.registrationHost(), def);
  }

  /** Merge icon metadata without rebuilding or weakening the provider config. */
  setCustomProviderIcon(
    id: ProviderName,
    customIcon: ProviderConfig['customIcon'] | undefined,
  ): { success: boolean; error?: string } {
    return setCustomProviderIcon(this.registrationHost(), id, customIcon);
  }

  /**
   * Register or replace a user-registered ACP agent (`acp:<id>`). The provider
   * config carries the non-secret definition and the stored probe verdict; env
   * values are read from the agent secret store at turn time.
   */
  registerAcpAgentProvider(def: AcpAgentDefinition, verdict?: AcpProbeVerdict): void {
    registerAcpAgentProvider(this.registrationHost(), def, verdict);
  }

  /** Remove a user-registered ACP agent provider. */
  removeAcpAgentProvider(id: string): void {
    removeAcpAgentProvider(this.registrationHost(), id);
  }

  /** Remove a user-defined custom provider. */
  removeCustomProvider(id: ProviderName): void {
    removeCustomProvider(this.registrationHost(), id);
  }

  /** Register a REMOTE provider (inference served by another machine's host).
   *  Appears in the picker like any provider; the manager runs tools locally. */
  registerRemoteProvider(provider: Provider): void {
    registerRemoteProvider(this.registrationHost(), provider);
  }

  /** Remove every registered remote provider (id prefix `remote-`). */
  clearRemoteProviders(): void {
    clearRemoteProviders(this.registrationHost());
  }

  /** The narrow slice of registry state the routing seam reads. */
  private routingHost(): ProviderRoutingHost {
    return {
      providers: this.providers,
      providerConfigs: this.providerConfigs,
      verificationRecords: this.verificationRecords,
      customProviderIds: this.customProviderIds,
      acpAgentIds: this.acpAgentIds,
      getAvailable: () => this.getAvailable(),
      isCircuitOpen: (name) => this.isCircuitOpen(name),
      findBestModel: () => this.capabilityRegistry?.findBestModel({ preferredTier: 'flagship' }),
    };
  }

  /**
   * True when the provider earned explicit trust for auto-routing: a verified
   * credential, or a user-owned custom endpoint (creating one is explicit by
   * definition). Everything else — env-detected keys, CLI login markers,
   * never-probed configs — ranks as fallback. Auto-detection therefore fills
   * gaps but never outranks a provider the user verified.
   */
  isTrustedForRouting(name: ProviderName): boolean {
    return isTrustedForRouting(this.routingHost(), name);
  }

  /** Find the best available provider for a given model ID. */
  findProviderForModel(modelId: string): Provider | undefined {
    return findProviderForModel(this.routingHost(), modelId);
  }

  /** Resolve the provider that should handle a model. */
  resolveProvider(modelId: string, preferredProvider?: ProviderName): Provider | undefined {
    return resolveProvider(this.routingHost(), modelId, preferredProvider);
  }

  /** Resolve an explicit recipient adapter without probing another provider. */
  resolveExactProvider(modelId: string, providerName: ProviderName): Provider | undefined {
    const scope = currentProviderExecutionScope();
    const provider = this.get(providerName);
    if (!provider?.isAvailable() || this.isCircuitOpen(providerName)) return undefined;
    if (
      scope &&
      !provider
        .listModels()
        .some((model) => model.id === modelId || model.aliases?.includes(modelId))
    )
      return undefined;
    return provider;
  }

  /** Return the best available model for "auto" fallback, using
   *  capability-based scoring instead of blind first-match. Falls back to
   *  the original first-match behavior if the capability registry returns
   *  nothing (e.g. all providers have open circuit breakers). */
  getFirstAvailableRouting(): { model: string; provider: ProviderName } | undefined {
    return getFirstAvailableRouting(this.routingHost());
  }

  /** Cheap local revalidation while a previously admitted sharing stream is
   * active. Never bind a changed/default account or refresh a provider here. */
  isVerifiedActiveShareAccount(name: ProviderName, accountId: string, model: string): boolean {
    if (name === 'github-models' || currentProviderExecutionScope() || !accountId) return false;
    const cfg = this.providerConfigs.get(name);
    const provider = this.providers.get(name);
    if (
      !cfg ||
      cfg.disabled ||
      cfg.activeAccountId !== accountId ||
      !provider?.isAvailable() ||
      this.verificationRecords.get(name)?.state !== 'verified' ||
      this.isCircuitOpen(name)
    )
      return false;
    // An explicit user model allowlist is an additional live restriction. The
    // current catalog was validated at stream admission; don't rediscover it on each token.
    return (
      !cfg.selectedModels?.length ||
      cfg.selectedModels.includes(model) ||
      provider
        .listModels()
        .some(
          (row) =>
            row.id === model && row.aliases?.some((alias) => cfg.selectedModels?.includes(alias)),
        )
    );
  }

  /** Bind a chat or auxiliary request to one account without mutating the
   * registry singleton. A missing binding must never mean "use the default". */
  async bindProviderAccount(provider: Provider, accountId: string): Promise<Provider | undefined> {
    if (provider.name === 'github-models') return undefined;
    const scope = currentProviderExecutionScope();
    const name = provider.name;
    if (scope) {
      return scope.providers.get(name) === provider && provider.config.activeAccountId === accountId
        ? provider
        : undefined;
    }
    if (name === 'freebuff') {
      // Its catalog uses the CLI-owned manicode profiles, outside generic CLI discovery.
      return discoverFreebuffAccounts().some((account) => account.id === accountId)
        ? provider
        : undefined;
    }
    if (CLI_HARNESS_PROVIDERS.has(name) || MANAGED_CLI_PROVIDERS.has(name)) {
      // Only harnesses implementing isolated profiles consume request.accountId.
      return supportsManagedCliAccounts(name) && resolveCliAccountById(name, accountId)
        ? provider
        : undefined;
    }
    const config = this.providerConfigs.get(name);
    if (!config) return undefined;
    if (name === 'kimicode') {
      const account = resolveCliAccountById(name, accountId);
      if (!account) return undefined;
      return (
        this.createProvider(name, {
          ...config,
          apiKey: undefined,
          authToken: createKimiCodeCliMarker(account.profileDir),
          activeAccountId: accountId,
        }) ?? undefined
      );
    }
    const bundle = await getStoredAccountBundle(name, accountId).catch(() => null);
    if (!bundle || (!bundle.values.apiKey && !bundle.values.authToken)) return undefined;
    return (
      this.createProvider(name, {
        ...config,
        apiKey: undefined,
        authToken: undefined,
        ...bundle.values,
        activeAccountId: accountId,
      }) ?? undefined
    );
  }

  /** Execute a stream request with automatic retries and circuit breaker. */
  async *executeWithRetry(
    request: StreamRequest,
    preferredProvider?: ProviderName,
    fallbackChain: string[] = [],
  ): AsyncGenerator<ProviderEvent> {
    if (preferredProvider === 'github-models' || request.requiredProvider === 'github-models') {
      yield { type: 'error', error: unavailableProviderReason('github-models')!, errorTransient: false };
      return;
    }
    const scope = currentProviderExecutionScope();
    if (scope && request.sessionId !== scope.sessionId) {
      yield { type: 'error', error: 'Device provider credentials belong to a different chat.' };
      return;
    }
    // An explicit account cannot inherit another provider/account from a bare
    // model fallback. Initially this preflight is qualified only for OpenCode.
    const explicitOpenCode = request.accountId !== undefined &&
      (preferredProvider === 'opencode' || request.requiredProvider === 'opencode');
    if (explicitOpenCode && (
      typeof request.accountId !== 'string' || !request.accountId.trim() ||
      (preferredProvider !== undefined && preferredProvider !== 'opencode') ||
      (request.requiredProvider !== undefined && request.requiredProvider !== 'opencode')
    )) {
      yield { type: 'error', error: 'The selected OpenCode account requires an exact OpenCode route.', errorTransient: false };
      return;
    }
    const chain = explicitOpenCode ? [request.model] : [request.model, ...fallbackChain];
    // A real completion is the strongest activity signal available: the user is
    // actively using this provider, so its catalog should not be sitting on an
    // idle-backoff interval while a turn runs.
    // Account-scoped admission refreshes B itself; a catch-up scheduler tick
    // could otherwise probe ambient A or another adapter as a side effect.
    if (!explicitOpenCode) getCatalogRefreshScheduler()?.noteActivity();

    for (let i = 0; i < chain.length; i++) {
      const currentModel = chain[i];
      // Do not call isAvailable/listModels on active A to route an explicit B.
      // The bound adapter below proves B's own catalog, or the turn refuses.
      const provider = explicitOpenCode
        ? this.get('opencode')
        : request.exactRecipientRoute && request.requiredProvider
          ? this.resolveExactProvider(currentModel, request.requiredProvider as ProviderName)
          : this.resolveProvider(currentModel, i === 0 ? preferredProvider : undefined);
      if (provider?.name === 'github-models') {
        yield { type: 'error', error: unavailableProviderReason('github-models')!, errorTransient: false };
        return;
      }
      if (request.requiredProvider && provider?.name !== request.requiredProvider) {
        yield {
          type: 'error',
          error:
            'The authorized provider is unavailable. This request cannot use a different provider.',
          ...(explicitOpenCode ? { errorTransient: false } : {}),
        };
        return;
      }

      if (!provider) {
        if (i === chain.length - 1) {
          yield { type: 'error', error: `No available provider for model: ${currentModel}`, ...(explicitOpenCode ? { errorTransient: false } : {}) };
          return;
        }
        providerLog.warn({ model: currentModel }, 'No provider available, trying fallback');
        continue;
      }

      if (provider.name === 'opencode' && request.accountId !== undefined && !explicitOpenCode) {
        yield { type: 'error', error: 'The selected OpenCode account requires an explicit provider route.', errorTransient: false };
        return;
      }
      if (explicitOpenCode && (provider.name !== 'opencode' || provider.config.disabled ||
        (!scope && (!this.providerConfigs.get('opencode') || this.providerConfigs.get('opencode')?.disabled)))) {
        yield { type: 'error', error: 'The selected OpenCode provider is disabled or unavailable.', errorTransient: false };
        return;
      }

      // Check circuit breaker
      if (this.isCircuitOpen(provider.name)) {
        providerLog.warn({ provider: provider.name }, 'Circuit breaker open, skipping');
        if (i === chain.length - 1) {
          yield { type: 'error', error: `Provider ${provider.name} circuit breaker open`, ...(explicitOpenCode ? { errorTransient: false } : {}) };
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

      // Resolve per-account provider instance when an explicit or active account
      // is configured (for API key, OAuth, or Kimi Code providers) without
      // mutating the global provider singleton. CLI harnesses receive accountId
      // directly on StreamRequest so they isolate their own HOME/config dir.
      const baseConfig = scope ? provider.config : this.providerConfigs.get(provider.name);
      if (scope && request.accountId && request.accountId !== baseConfig?.activeAccountId) {
        yield {
          type: 'error',
          error: 'The linked grant does not contain the selected provider account.',
          errorTransient: false,
        };
        return;
      }
      const effectiveAccountId = request.accountId ?? baseConfig?.activeAccountId;
      let streamProvider: Provider | undefined;
      if (explicitOpenCode && !provider.admitExplicitAccountRoute) {
        yield { type: 'error', error: 'The selected OpenCode account cannot be admitted safely.', errorTransient: false };
        return;
      }
      try {
        streamProvider = effectiveAccountId
          ? await this.bindProviderAccount(provider, effectiveAccountId)
          : provider;
      } catch (error) {
        if (!explicitOpenCode) throw error;
        yield { type: 'error', error: 'The selected OpenCode account binding changed.', errorTransient: false };
        return;
      }
      if (!streamProvider) {
        yield {
          type: 'error',
          error: `The selected account for ${provider.name} is unavailable. Reconnect it or choose another account.`,
          errorTransient: false,
        };
        return;
      }

      let accountRoute: ExplicitProviderAccountRoute | undefined;
      // Recheck the current host authority, not the captured mutable preference.
      // The grant scope owns its adapter, never the global registry. A changing
      // active A is not itself a reason to reject an explicitly selected B.
      const currentAccountConfig = (): ProviderConfig | undefined => {
        if (!effectiveAccountId || request.signal?.aborted) return undefined;
        try {
          const liveScope = currentProviderExecutionScope();
          if (liveScope !== scope || this.get('opencode') !== provider ||
              provider.config.disabled || this.isCircuitOpen('opencode')) return undefined;
          const cfg = liveScope ? provider.config : this.providerConfigs.get('opencode');
          if (!cfg || cfg.disabled || (liveScope &&
              (request.sessionId !== liveScope.sessionId || cfg.activeAccountId !== effectiveAccountId))) return undefined;
          return cfg;
        } catch { return undefined; }
      };
      const accountRouteCurrent = (): boolean => {
        const cfg = currentAccountConfig();
        if (!cfg || !accountRoute || accountRoute.accountId !== effectiveAccountId) return false;
        try {
          return allowsExplicitAccountModel('opencode', accountRoute.model, currentModel, cfg.selectedModels) &&
            accountRoute.isCurrent();
        } catch { return false; }
      };
      if (explicitOpenCode) {
        // The existing account binder (grant or managed profile) ran above.
        // Only the same adapter may produce the in-process scoped proof.
        if (streamProvider !== provider || !effectiveAccountId || !streamProvider.admitExplicitAccountRoute || !currentAccountConfig()) {
          yield { type: 'error', error: 'The selected OpenCode account cannot be admitted safely.', errorTransient: false };
          return;
        }
        if (request.signal?.aborted) return;
        try {
          accountRoute = await streamProvider.admitExplicitAccountRoute(effectiveAccountId, currentModel, request.signal);
        } catch { /* unverified scoped catalog is never permission to use A */ }
        if (request.signal?.aborted) return;
        if (!accountRouteCurrent()) {
          yield { type: 'error', error: 'The selected OpenCode account or enabled model is unavailable or changed.', errorTransient: false };
          return;
        }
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
      const isCodexFamily = provider.name === 'codex';
      try {
        for (;;) {
          const attemptStartedAt = performance.now();
          let firstContentAt: number | undefined;
          let hasContent = false;
          // Some CLIs finish work before a transport error. Only a completed
          // Codex result in the native ledger has a supported continuation.
          let toolDispatched = false;
          let uncarriedWork = false;
          let accTokensIn = 0;
          let accTokensOut = 0;
          let accTokensCacheExcluded = 0;
          let accTokensCacheRead: number | undefined;
          let accTokensCacheWrite: number | undefined;
          let accBillingTokensIn: number | undefined;
          let accBillingTokensOut: number | undefined;
          let accReportedCostUsd: number | undefined;
          let accBillingUsageSamples: ProviderEvent['billingUsageSamples'];
          let usageAccountId: string | undefined = effectiveAccountId;
          // A yielded error event the loop chose to suppress for a same-model
          // retry (set instead of surfacing it to the caller).
          let yieldedRetriable: string | undefined;
          // A terminal retriable error already surfaced with an honest banner.
          let terminalSurfaced = false;
          // An error event already yielded to the caller this attempt. When
          // set, the empty-response fallback below stays silent so the turn
          // ends with the single real banner instead of two stacked errors.
          let surfacedError = false;
          let surfacedErrorMessage = '';
          try {
            if (accountRoute && !accountRouteCurrent()) {
              if (request.signal?.aborted) return;
              yield { type: 'error', error: 'The selected OpenCode account or enabled model changed.', errorTransient: false };
              return;
            }
            const attemptRequest = {
              ...enforceChatProviderIsolation(provider.name, request),
              model: currentModel,
              ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
              ...(isCodexFamily && carriedToolLedger.size > 0
                ? { messages: [...request.messages, ...carriedToolLedger.values()] }
                : {}),
            };
            const stream = accountRoute
              ? accountRoute.streamResponse(attemptRequest, accountRouteCurrent)
              : streamProvider.streamResponse(attemptRequest);

            const turn =
              request.sessionId && request.harnessRole
                ? {
                    sessionId: request.sessionId,
                    role: request.harnessRole,
                    agentId: request.harnessAgentId,
                    provider: provider.name,
                    model: currentModel,
                    accountId: effectiveAccountId,
                    onToolDispatch: () => {
                      toolDispatched = true;
                    },
                  }
                : undefined;
            for await (const event of withBridgeWorkspace(request.workingDirectory, stream, turn)) {
              if (
                event.type === 'file_edit' ||
                (event.type === 'tool_executed' && !(isCodexFamily && event.toolName))
              ) {
                uncarriedWork = true;
              }
              if (event.type === 'error' && !request.signal?.aborted) {
                const message = typeof event.error === 'string' ? event.error : '';
                rememberProviderOutcome(
                  baseConfig,
                  accountRoute ? effectiveAccountId : event.accountId ?? usageAccountId,
                  currentModel,
                  { error: message },
                );
                if (toolDispatched || uncarriedWork) {
                  this.recordFailure(provider.name, message);
                  yield {
                    ...event,
                    errorTransient: false,
                    ...(toolDispatched ? { toolDispatched: true } : {}),
                  };
                  return;
                }
                // `errorTransient` is the provider's own verdict, computed from
                // the raw failure. Text matching stays as the fallback for
                // adapters that only surface a message.
                const retriable = shouldRetryProviderEvent(event) && (!accountRoute || accountRouteCurrent());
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
                  if (provider.name === 'codex' && isTransientCodexFailure(message)) {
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
              if (event.type === 'error') {
                surfacedError = true;
                if (typeof event.error === 'string') surfacedErrorMessage = event.error;
              }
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
                if (event.accountId && !accountRoute) usageAccountId = event.accountId;
              }
              yield event;
            }
          } catch (streamError: unknown) {
            if (!request.signal?.aborted)
              rememberProviderOutcome(baseConfig, usageAccountId, currentModel, {
                error: streamError,
              });
            if (toolDispatched || uncarriedWork || streamError instanceof ProviderReplayBlocked) {
              const diagnostic = safeProviderDiagnostic(provider.name, 'stream', streamError);
              this.recordFailure(provider.name);
              if (!request.signal?.aborted)
                yield {
                  type: 'error',
                  error: safeProviderFailureMessage(provider.name, diagnostic),
                  errorTransient: false,
                  ...(toolDispatched ? { toolDispatched: true } : {}),
                };
              return;
            }
            if (
              attempt < SAME_MODEL_MAX_RETRIES &&
              !request.signal?.aborted &&
              this.isRetriableProviderError(streamError) &&
              (!accountRoute || accountRouteCurrent())
            ) {
              attempt += 1;
              const retryCause = this.recordRetryCause(provider.name, streamError);
              providerLog.warn(
                { provider: provider.name, model: currentModel, attempt, cause: retryCause },
                'Transient provider throw — retrying same model',
              );
              if (hasContent) yield { type: 'attempt_reset' };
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
            if (hasContent) yield { type: 'attempt_reset' };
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
            // A slow first token is only fixable if it says where it came from.
            // The prompt size is the part Kory controls: every CLI turn re-sends
            // the system prompt, the tool catalog and the conversation.
            if (ttftMs !== undefined && ttftMs >= SLOW_FIRST_TOKEN_MS) {
              providerLog.info(
                {
                  provider: provider.name,
                  model: currentModel,
                  ttftMs: Math.round(ttftMs),
                  totalMs: Math.round(latencyMs),
                  promptChars: approximatePromptChars(request),
                  toolCount: request.tools?.length ?? 0,
                  messageCount: request.messages.length,
                  attempt: attempt + 1,
                },
                'Slow first token',
              );
            }
            // A successful provider turn is the strongest account proof we have.
            // Local files, env vars, and CLI presence remain "detected" until the
            // provider actually accepts a request; after that, Billing and
            // Settings may truthfully show the connection as active.
            const checkedAt = Date.now();
            const providerConfig = this.providerConfigs.get(provider.name);
            const verificationScope: ProviderVerificationScope = providerConfig?.custom
              ? 'runtime'
              : verificationScopeFor(provider.name);
            // A successful explicit B turn is not proof of globally active A.
            // A linked grant must not upgrade the host-global verifier either.
            if (!accountRoute || (!scope &&
                providerConfig?.activeAccountId === effectiveAccountId && accountRouteCurrent())) {
              this.verificationRecords.set(provider.name, {
                state: 'verified',
                checkedAt,
                scope: verificationScope,
              });
              if (providerConfig) {
                providerConfig.lastVerifiedAt = checkedAt;
                providerConfig.lastVerificationScope = verificationScope;
              }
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
            if (!surfacedError && !request.signal?.aborted) {
              rememberProviderOutcome(baseConfig, usageAccountId, currentModel, { success: true });
            }
            this.recordSuccess(provider.name);
            return;
          }

          if (!surfacedError) {
            yield {
              type: 'error',
              ...(toolDispatched || uncarriedWork || carriedToolLedger.size > 0
                ? { errorTransient: false, toolDispatched: true }
                : {}),
              error: `The model returned an empty response. The provider ${provider.name} did not stream any content before timing out or closing. Try again, switch model/provider, or split a large prompt.`,
            };
          }
          this.recordFailure(provider.name, surfacedErrorMessage || undefined);
          return;
        }
      } catch (err: unknown) {
        const diagnostic = safeProviderDiagnostic(provider.name, 'stream', err);
        providerLog.error({ ...diagnostic, model: currentModel }, 'Provider error');
        this.recordFailure(provider.name, err instanceof Error ? err.message : String(err));

        if (i === chain.length - 1) {
          if (provider.name === 'codex' && isTransientCodexFailure(err)) {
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
    return setProviderCredentials(this.credentialHost(), name, credentials, options);
  }

  /** The narrow slice of registry state the credential seam reads/writes. */
  private credentialHost(): ProviderCredentialHost {
    return {
      visibleProviderNames: () => this.getVisibleProviderNames(),
      providerConfigs: this.providerConfigs,
      providers: this.providers,
      circuitStates: this.circuitStates,
      verificationRecords: this.verificationRecords,
      userDisconnected: this.userDisconnected,
      autoDetectedSources: this.autoDetectedSources,
      authModeFor: (name) => this.authModeFor(name),
      isCustomProvider: (name) => this.customProviderIds.has(name),
      hasBedrockEnvironment: () => this.hasBedrockEnvironment(),
      createProvider: (name, config) => this.createProvider(name, config),
      verifyConnection: (name, credentials, options) =>
        this.verifyConnection(name, credentials, options),
      clearKeyInvalid: (name) => this.clearKeyInvalid(name),
    };
  }

  /** Force-refresh a provider instance from current stored config. */
  refreshProvider(name: ProviderName): { success: boolean; error?: string } {
    return refreshProviderInstance(this.refreshHost(), name);
  }

  /** Remove a provider's API key. */
  removeApiKey(name: ProviderName): void {
    removeProviderApiKey(this.credentialHost(), name);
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
    initializeProviderRegistry(this.initHost());
  }

  /** The narrow slice of registry state the initialization sweep needs. */
  private initHost(): ProviderInitHost {
    return {
      config: this.config,
      providerConfigs: this.providerConfigs,
      providers: this.providers,
      customProviderIds: this.customProviderIds,
      verificationRecords: this.verificationRecords,
      createProvider: (name, config) => this.createProvider(name, config),
      registerAcpAgentProvider: (def, verdict) => this.registerAcpAgentProvider(def, verdict),
      logProviderStatus: () => this.logProviderStatus(),
    };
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
    return buildProviderConfig(name, this.config?.providers?.[name]);
  }

  private createProvider(name: ProviderName, config: ProviderConfig): Provider | null {
    return createProviderInstance(name, config, this.customProviderIds);
  }

  /** Resolve envelope-encrypted credentials after encryption is initialized. */
  async initializeEncryptedCredentials(): Promise<void> {
    return initializeEncryptedProviderCredentials(this.credentialHost());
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
