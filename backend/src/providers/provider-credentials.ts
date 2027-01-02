import { invalidateCustomImageDeclarations } from './custom-image-declarations';
/**
 * Credential seam of the ProviderRegistry.
 *
 * `setProviderCredentials` owns the full connect/save path: env fallback
 * resolution, GitLab/custom URL normalization, validation, the re-probe
 * decision, persistence of the verification verdict onto the stored config,
 * adapter (re)construction, and connect-time catalog warm-up. Preferences-only
 * saves deliberately keep the live adapter. `validateProviderCredentials` is
 * the per-auth-mode shape check, `removeProviderApiKey` the disconnect, and
 * `initializeEncryptedProviderCredentials` the post-boot envelope-decrypt
 * upgrade.
 *
 * All state flows through the narrow `ProviderCredentialHost`; the registry
 * remains the owner of record.
 */

import { providerLog, serverLog } from '../logger';
import type { ProviderAuthMode, ProviderConfig, ProviderName } from '@koryphaios/shared';
import { normalizeGitLabBaseUrl } from './gitlab';
import { normalizeCustomProviderBaseUrl } from './custom';
import { cliAutoEnableCreds } from './cli-detection';
import {
  CLI_HARNESS_PROVIDERS,
  MANAGED_CLI_PROVIDERS,
  DEDICATED_CAPABILITY_PROVIDER_NAMES,
  unavailableProviderReason,
} from './provider-taxonomy';
import { detectEnvKey, detectEnvUrl } from './provider-factory';
import { verificationScopeFor } from './provider-verification';
import { secureDecrypt, isUsingSecureEncryption } from '../security';
import { refreshAllProviderAccountsCache } from './provider-accounts';
import { ENV_API_KEY_MAP, ENV_AUTH_TOKEN_MAP, PROVIDER_AUTH_MODE } from './constants';
import type { Provider } from './types';
import type {
  CircuitState,
  ProviderConnectionMaterial,
  ProviderConnectionState,
  ProviderCredentialInput,
  ProviderVerificationRecord,
  ProviderVerificationResult,
  ProviderVerificationScope,
  SetCredentialsOptions,
  SetCredentialsResult,
  VerifyConnectionOptions,
} from './provider-registry-types';

/**
 * Upper bound for the connect-time live model catalog fetch in
 * setCredentials. Explicit connects await the provider's real model list so
 * the picker shows it immediately; this cap guarantees a slow catalog can
 * never hang the connect request (verification already proved the endpoint,
 * and background discovery keeps going).
 */
const CONNECT_CATALOG_TIMEOUT_MS = 15_000;

/** The narrow slice of registry state the credential seam reads/writes. */
export interface ProviderCredentialHost {
  visibleProviderNames(): ProviderName[];
  providerConfigs: Map<ProviderName, ProviderConfig>;
  providers: Map<ProviderName, Provider>;
  circuitStates: Map<ProviderName, CircuitState>;
  verificationRecords: Map<ProviderName, ProviderVerificationRecord>;
  userDisconnected: Set<ProviderName>;
  autoDetectedSources: Map<ProviderName, string>;
  authModeFor(name: ProviderName): ProviderAuthMode;
  isCustomProvider(name: ProviderName): boolean;
  hasBedrockEnvironment(): boolean;
  createProvider(name: ProviderName, config: ProviderConfig): Provider | null;
  verifyConnection(
    name: ProviderName,
    credentials?: ProviderConnectionMaterial,
    options?: VerifyConnectionOptions,
  ): Promise<ProviderVerificationResult>;
  clearKeyInvalid(name: ProviderName): void;
}

/** Set/update provider credentials. */
export async function setProviderCredentials(
  host: ProviderCredentialHost,
  name: ProviderName,
  credentials: ProviderCredentialInput,
  options: SetCredentialsOptions = {},
): Promise<SetCredentialsResult> {
  try {
    if (!host.visibleProviderNames().includes(name)) {
      return { success: false, error: 'Unknown provider' };
    }
    const unavailableReason = unavailableProviderReason(name);
    if (unavailableReason) return { success: false, error: unavailableReason };

    const existing = host.providerConfigs.get(name);
    const isEnvAuth = host.authModeFor(name) === 'env_auth';

    // Material the caller passed explicitly marks a user-owned connection;
    // autoDetectProviders passes nothing it did not find on the machine.
    const userSuppliedMaterial = !!(
      credentials.apiKey?.trim() ||
      credentials.authToken?.trim() ||
      credentials.baseUrl?.trim()
    );
    if (options.autoDetected !== true && userSuppliedMaterial) {
      host.autoDetectedSources.delete(name);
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
      (!isEnvAuth ? detectEnvKey(name) : null) ||
      undefined;
    // CLI harnesses own their credentials. A reconnect must re-read the local
    // CLI state, never ask the user to paste a token Koryphaios does not own.
    const localCliAuth = CLI_HARNESS_PROVIDERS.has(name) ? cliAutoEnableCreds(name) : null;
    const resolvedAuthToken = CLI_HARNESS_PROVIDERS.has(name)
      ? localCliAuth?.authToken
      : credentials.authToken?.trim() || existing?.authToken || undefined;
    const rawResolvedBaseUrl =
      credentials.baseUrl?.trim() || existing?.baseUrl || detectEnvUrl(name) || undefined;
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
    const resolvedDeployment = credentials.deployment?.trim() || existing?.deployment || undefined;
    const resolvedAwsRegion = credentials.awsRegion?.trim() || existing?.awsRegion || undefined;
    const resolvedAwsSessionToken =
      credentials.awsSessionToken?.trim() || existing?.awsSessionToken || undefined;

    // Return the CLI's actionable local state rather than the generic
    // auth-only validation error when there is no existing session marker.
    if (CLI_HARNESS_PROVIDERS.has(name) && !resolvedAuthToken) {
      return host.verifyConnection(name);
    }

    const nextConnection = {
      apiKey: resolvedApiKey,
      authToken: resolvedAuthToken,
      baseUrl: resolvedBaseUrl,
      deployment: resolvedDeployment,
      awsRegion: resolvedAwsRegion,
      awsSessionToken: resolvedAwsSessionToken,
    };

    const validation = validateProviderCredentials(host, name, nextConnection, existing);
    if (!validation.success) return validation;

    const connectionChanged =
      existing?.apiKey !== nextConnection.apiKey ||
      existing?.authToken !== nextConnection.authToken ||
      existing?.baseUrl !== nextConnection.baseUrl ||
      existing?.deployment !== nextConnection.deployment ||
      existing?.awsRegion !== nextConnection.awsRegion ||
      existing?.awsSessionToken !== nextConnection.awsSessionToken;
    let acceptedState: ProviderConnectionState =
      host.verificationRecords.get(name)?.state ?? 'unknown';
    let acceptedScope: ProviderVerificationScope | undefined =
      host.verificationRecords.get(name)?.scope;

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
      const verification = await host.verifyConnection(name, nextConnection, {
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
          !['api_key', 'api_key_or_auth'].includes(host.authModeFor(name))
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
        invalidateCustomImageDeclarations(failedConfig);
        host.providerConfigs.set(name, failedConfig);
        host.providers.delete(name);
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
      disabledByUser: undefined, // A reconnect retires a previous Disconnect
      headers: existing?.headers,
    };

    if (providerConfig.custom && (connectionChanged || existing?.disabled))
      invalidateCustomImageDeclarations(providerConfig);
    host.providerConfigs.set(name, providerConfig);

    // A preference-only save (Manage Models, context window, selector
    // visibility) cannot change transport, so it must keep the live adapter.
    // Rebuilding one produced a fresh instance with an empty catalog while the
    // deliberate no-refresh rule skipped discovery, so the card showed "No
    // models were reported" until a manual refresh. Mutating the existing
    // config keeps context-window readers current without discarding the
    // catalog.
    const provider = options.preferenceOnly
      ? (host.providers.get(name) ?? host.createProvider(name, providerConfig))
      : host.createProvider(name, providerConfig);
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
      host.providers.set(name, provider);
      host.circuitStates.delete(name); // Reset circuit breaker
      host.clearKeyInvalid(name); // New key may be valid
      host.verificationRecords.set(name, {
        state: acceptedState,
        checkedAt: verifiedAt ?? Date.now(),
        scope: acceptedScope ?? verificationScope ?? verificationScopeFor(name),
      });
      if (options.autoDetected !== true) host.userDisconnected.delete(name);
      providerLog.info({ provider: name }, 'Provider configured');
      return { success: true };
    }
    if (DEDICATED_CAPABILITY_PROVIDER_NAMES.has(name)) {
      host.clearKeyInvalid(name);
      host.verificationRecords.set(name, {
        state: acceptedState,
        checkedAt: verifiedAt ?? Date.now(),
        scope: acceptedScope ?? verificationScope ?? verificationScopeFor(name),
      });
      if (options.autoDetected !== true) host.userDisconnected.delete(name);
      providerLog.info({ provider: name }, 'Dedicated capability provider configured');
      return { success: true };
    }
    return { success: false, error: 'Failed to initialize provider' };
  } catch (err: unknown) {
    return { success: false, error: 'Provider configuration could not be initialized.' };
  }
}

export function validateProviderCredentials(
  host: ProviderCredentialHost,
  name: ProviderName,
  credentials: ProviderConnectionMaterial,
  existing?: ProviderConfig,
): { success: boolean; error?: string } {
  const authMode = host.authModeFor(name);
  const apiKey = credentials.apiKey?.trim();
  const authToken = credentials.authToken?.trim();
  const baseUrl = credentials.baseUrl?.trim();
  const deployment = credentials.deployment?.trim() || existing?.deployment?.trim();

  // Custom providers only require a base URL; the API key is optional.
  if (existing?.custom || host.isCustomProvider(name)) {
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
    const envReady = host.hasBedrockEnvironment();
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

/** Remove a provider's API key. */
export function removeProviderApiKey(host: ProviderCredentialHost, name: ProviderName): void {
  const config = host.providerConfigs.get(name);
  if (config) {
    config.apiKey = undefined;
    config.authToken = undefined;
    config.autoDetected = undefined;
    config.lastVerifiedAt = undefined;
    config.lastVerificationScope = undefined;
    config.lastVerificationState = undefined;
    config.disabled = true;
    // Record that this flag is user intent, so an auto-written default entry
    // cannot be confused with it and auto-detection cannot undo the disconnect.
    config.disabledByUser = true;
    invalidateCustomImageDeclarations(config);
    host.providerConfigs.set(name, config);
  }
  host.providers.delete(name);
  host.circuitStates.delete(name);
  host.verificationRecords.delete(name);
  // Disconnect is user intent: autodetect must not silently reconnect the
  // same material later in this session.
  host.userDisconnected.add(name);
  host.autoDetectedSources.delete(name);
  providerLog.info({ provider: name }, 'Provider disconnected');
}

/** Resolve envelope-encrypted credentials after encryption is initialized. */
export async function initializeEncryptedProviderCredentials(
  host: ProviderCredentialHost,
): Promise<void> {
  await refreshAllProviderAccountsCache();
  if (!isUsingSecureEncryption()) return;
  for (const name of Object.keys(PROVIDER_AUTH_MODE) as ProviderName[]) {
    const config = host.providerConfigs.get(name);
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
      host.providerConfigs.set(name, updated);
      const provider = updated.disabled ? null : host.createProvider(name, updated);
      if (provider) host.providers.set(name, provider);
    }
  }
}
