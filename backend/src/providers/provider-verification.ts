/**
 * Provider verification seam of the ProviderRegistry.
 *
 * `verifyProviderConnection` is the policy layer: it runs the per-provider
 * probe, optionally upgrades a catalog pass to a runtime-level one (one real
 * generation, opt-in because it costs tokens), and decides whether the probe
 * outcome may update the process-local verification record and the persisted
 * `lastVerifiedAt`/`lastVerificationScope` fields. `probeProviderConnection`
 * is the per-provider probe switch — CLI login checks, catalog shape probes,
 * service-specific probes — and never mutates stored state itself beyond the
 * documented definitive-401 disable.
 *
 * The host interface is the narrow slice of registry state this seam needs;
 * `ProviderRegistry` supplies it from its private fields.
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ProviderAuthMode, ProviderConfig, ProviderName } from '@koryphaios/shared';
import { serverLog } from '../logger';
import {
  buildAuthHeaders,
  getVerifyUrl,
  withOpenRouterAttribution,
  GEMINI_V1BETA_BASE,
  GEMINI_V1_BASE,
  PROVIDER_BASE_URLS,
} from './api-endpoints';
import { exchangeGitHubTokenForCopilotAsync } from './copilot';
import {
  BUILTIN_ACP_CLI_BY_PROVIDER,
  BuiltinAcpCliProvider,
} from './acp/builtin-cli-provider';
import {
  CHATGPT_DIRECT_AUTH_MARKER,
  ChatgptDirectAuthError,
  fetchChatgptDirectModels,
  getChatgptDirectAccessToken,
  hasChatgptDirectConnection,
} from './chatgpt-direct-auth';
import {
  locateWorkBuddyDesktopApp,
  resolveWorkBuddyDesktopRuntime,
} from './workbuddy-desktop-runtime';
import { locateDeepAiCodeInstall } from './deepai-code-runtime';
import { FreebuffProvider } from './freebuff-cli';
import { BOB_BASE_URL, bobVerificationHeaders } from './bob';
import { ensureFreebuffRuntimeReady } from './freebuff-runtime';
import { BedrockProvider } from './bedrock';
import { verifyGitLabDuoAccess } from './gitlab';
import { verifySapAiConnection } from './sapai';
import { NOTION_API_VERSION, NOTION_BASE_URL } from './notion';
import { probeCustomProvider } from './custom';
import { getCapabilityAdapter, resolveCapabilityConfig } from './capabilities';
import {
  detectCodexCLILogin,
  detectClaudeCodeLogin,
  detectGrokCLILogin,
  detectCodeBuddyCLILogin,
  detectAntigravityCLILogin,
  detectCursorCLILogin,
  detectQoderCliLogin,
  detectHermesCliLogin,
  detectDevinCLILogin,
  detectOmnirushCLILogin,
  detectOpenCodeCLILogin,
  discoverFreebuffAccounts,
} from './auth-utils';
import { probeCliConnection, probeCliVersionCached, whichBinary } from './cli-detection';
import { cliVersionWarning, getCliVersionRange, parseCliVersion } from './cli-compatibility';
import { discoverCliAccounts } from './cli-accounts';
import {
  CLI_HARNESS_PROVIDERS,
  MANAGED_CLI_PROVIDERS,
  LOCAL_PROVIDER_KEYS,
  UNSUPPORTED_CHAT_PROVIDER_NAMES,
  DEDICATED_CAPABILITY_PROVIDER_NAMES,
  unavailableProviderReason,
} from './provider-taxonomy';
import { resolveKimiCodeAccessToken } from './kimicode-auth';
import { verifyRuntimeCompletion } from './runtime-verification';
import { LLAMACPP_DEFAULT, LMSTUDIO_DEFAULT, providerDefaultBaseUrl } from './constants';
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
import type { Provider } from './types';
import type {
  ProviderConnectionMaterial,
  ProviderVerificationRecord,
  ProviderVerificationResult,
  ProviderVerificationScope,
  VerifyConnectionOptions,
} from './provider-registry-types';

/** The narrow slice of registry state the verification seam reads/writes. */
export interface ProviderVerificationHost {
  getProviderConfig(name: ProviderName): ProviderConfig | undefined;
  isCustomProvider(name: ProviderName): boolean;
  /** Persist a definitive 401 against the stored key (no-op without a DB). */
  markKeyInvalid(name: ProviderName, lastError: string): void;
  /** Definitive rejection path: mark the stored config disabled and drop the live adapter. */
  disableProvider(name: ProviderName): void;
  hasBedrockEnvironment(): boolean;
  createProvider(name: ProviderName, config: ProviderConfig): Provider | null;
  verificationRecords: Map<ProviderName, ProviderVerificationRecord>;
}

export function verificationScopeFor(name: ProviderName): ProviderVerificationScope {
  if (CLI_HARNESS_PROVIDERS.has(name) || MANAGED_CLI_PROVIDERS.has(name)) return 'account';
  if (LOCAL_PROVIDER_KEYS.has(name) || String(name).startsWith('custom:')) return 'endpoint';
  if (
    name === 'sapai' ||
    name === 'bedrock' ||
    name === 'github-models' ||
    name === 'azure' ||
    name === 'azurecognitive'
  )
    return 'catalog';
  return 'credential';
}

/**
 * Warning-only qualified-version check for CLI-backed providers. Probes the
 * installed binary (async, cached; never spawnSync in a status path) and
 * records a warning when the version falls outside the floor/ceiling range.
 * Never fails verification and never disables the provider. Returns the
 * warning so it can ride on the verification result and the status row.
 */
export async function cliVersionWarningFor(
  name: ProviderName,
  binary?: string | null,
): Promise<string | undefined> {
  const range = getCliVersionRange(name);
  if (!range) return undefined;
  const bin = binary ?? whichBinary(range.binary);
  if (!bin) return undefined;
  const probed = parseCliVersion(await probeCliVersionCached(bin, name));
  const warning = cliVersionWarning(name, probed);
  if (warning) {
    serverLog.warn(
      { provider: name, probedVersion: probed, floor: range.floor, ceiling: range.ceiling },
      warning,
    );
  }
  return warning;
}

/** Rehydrate a process-local record from a config that persisted a past verdict. */
export function restoreVerificationRecord(
  records: Map<ProviderName, ProviderVerificationRecord>,
  name: ProviderName,
  config: ProviderConfig,
): void {
  if (config.disabled || !config.lastVerifiedAt || !config.lastVerificationScope) return;
  records.set(name, {
    // Older configs predate lastVerificationState and could only have been
    // verified-grade; custom endpoints persist 'detected' explicitly.
    state: config.lastVerificationState ?? 'verified',
    checkedAt: config.lastVerifiedAt,
    scope: config.lastVerificationScope,
  });
}

/**
 * Validate provider credentials and retain a process-local verdict. The
 * record is updated only when probing the active config (or immediately
 * after setCredentials installs a newly verified config), so a rejected
 * replacement key cannot poison the last working provider's state.
 */
export async function verifyProviderConnection(
  host: ProviderVerificationHost,
  name: ProviderName,
  credentials?: ProviderConnectionMaterial,
  options: VerifyConnectionOptions = {},
): Promise<ProviderVerificationResult> {
  if (name === 'github-models') return { success: false, error: unavailableProviderReason(name) };
  const existing = host.getProviderConfig(name);
  const probesActiveConfig =
    credentials == null ||
    ((credentials.apiKey ?? undefined) === (existing?.apiKey ?? undefined) &&
      (credentials.authToken ?? undefined) === (existing?.authToken ?? undefined) &&
      (credentials.baseUrl ?? undefined) === (existing?.baseUrl ?? undefined) &&
      (credentials.deployment ?? undefined) === (existing?.deployment ?? undefined));
  let result = await probeProviderConnection(host, name, credentials);

  // Warning-only qualified-version check for CLI-backed providers: a probed
  // version outside the floor/ceiling range is surfaced on the result and
  // the verification record, and logged, but never fails verification.
  if (result.success && getCliVersionRange(name)) {
    const warning = await cliVersionWarningFor(name);
    if (warning) result = { ...result, versionWarning: warning };
  }
  if (!probesActiveConfig) {
    // A non-active-config probe must not overwrite the record, but a stale
    // warning from an older binary must not survive either.
    const record = host.verificationRecords.get(name);
    if (record) record.versionWarning = result.versionWarning;
    return result;
  }

  // A catalog probe cannot see plan entitlement, key scoping, or per-model
  // access. When the caller explicitly asked for a full check, close that gap
  // with one real generation. Never on the polled auto-connect path: that
  // would spend tokens on every status poll.
  if (options.runtimeCheck && result.success) {
    result = await applyRuntimeVerification(host, name, existing, result);
  }

  const previous = host.verificationRecords.get(name);
  const nextState = result.state ?? (result.success ? 'verified' : 'failed');
  if (previous?.state === 'verified') {
    if (result.success && nextState === 'detected') {
      previous.versionWarning = result.versionWarning;
      return {
        success: true,
        state: 'verified',
        ...(result.versionWarning && { versionWarning: result.versionWarning }),
      };
    }
    if (!result.success && !isDefinitiveVerificationFailure(result.error)) {
      return result;
    }
  }

  const checkedAt = Date.now();
  const scope = result.scope ?? verificationScopeFor(name);
  host.verificationRecords.set(name, {
    state: nextState,
    checkedAt,
    scope,
    ...(result.error && { error: result.error }),
    ...(result.versionWarning && { versionWarning: result.versionWarning }),
  });
  if (nextState === 'verified' && existing) {
    existing.lastVerifiedAt = checkedAt;
    existing.lastVerificationScope = scope;
  } else if (nextState === 'failed' && existing && isDefinitiveVerificationFailure(result.error)) {
    existing.lastVerifiedAt = undefined;
    existing.lastVerificationScope = undefined;
  }
  return result;
}

/**
 * Families that are verified by their own authority or have no completion
 * contract. Kept next to the CLI/unsupported sets it mirrors so the two lists
 * can be compared by eye.
 */
function runtimeCheckIneligible(name: ProviderName): string | null {
  if (name === 'workbuddy-desktop' || name === 'deepai-code') return 'desktop';
  if (CLI_HARNESS_PROVIDERS.has(name) || MANAGED_CLI_PROVIDERS.has(name)) return 'CLI';
  if (LOCAL_PROVIDER_KEYS.has(name)) return 'local';
  // Capability-only providers are also absent from the chat surface, but the
  // dedicated reason is more useful to the settings UI than "unsupported".
  if (DEDICATED_CAPABILITY_PROVIDER_NAMES.has(name)) return 'capability-only';
  if (UNSUPPORTED_CHAT_PROVIDER_NAMES.has(name)) return 'unsupported';
  if (String(name).startsWith('remote-')) return 'remote';
  // Deployment-, project-, or OAuth-bound hosts verify their binding through
  // the catalog; a synthetic generation adds cost without adding evidence.
  if (name === 'azure' || name === 'azurecognitive' || name === 'bedrock') return 'deployment';
  if (name === 'vertexai' || name === 'sapai' || name === 'copilot') return 'hosted-resource';
  if (name === 'codex-auth' || name === 'codebuff') return 'own-authority';
  return null;
}

/**
 * Upgrade a catalog-level pass to a runtime-level one, or surface a
 * definitive refusal.
 *
 * A transient generation failure deliberately keeps the catalog verdict: a
 * rate-limited provider is not a misconfigured one, and reporting it as
 * broken would be a lie the user cannot act on.
 */
async function applyRuntimeVerification(
  host: ProviderVerificationHost,
  name: ProviderName,
  existing: ProviderConfig | undefined,
  catalogResult: ProviderVerificationResult,
): Promise<ProviderVerificationResult> {
  const config = existing;
  if (!config) return catalogResult;

  const ineligible = runtimeCheckIneligible(name);
  if (ineligible) return catalogResult;

  const adapter = host.createProvider(name, config);
  if (!adapter || !adapter.isAvailable()) return catalogResult;

  const outcome = await verifyRuntimeCompletion(name, adapter);
  if (outcome.kind === 'skipped') return catalogResult;

  if (outcome.kind === 'generated') {
    // 'runtime' is the strongest scope: the account produced a completion.
    return { success: true, state: 'verified', scope: 'runtime' };
  }

  if (outcome.kind === 'refused') {
    return { success: false, state: 'failed', error: outcome.error };
  }

  // Transient: preserve the catalog verdict, but carry the reason so the
  // settings note can say the generation check was inconclusive.
  return {
    success: true,
    state: catalogResult.state,
    scope: catalogResult.scope,
    error: outcome.error,
  };
}

export async function probeProviderConnection(
  host: ProviderVerificationHost,
  name: ProviderName,
  credentials?: ProviderConnectionMaterial,
): Promise<ProviderVerificationResult> {
  const unavailableReason = unavailableProviderReason(name);
  if (unavailableReason) return { success: false, error: unavailableReason };

  const existing = host.getProviderConfig(name);
  const apiKey = credentials?.apiKey ?? existing?.apiKey;
  const authToken = credentials?.authToken ?? existing?.authToken;
  const baseUrl = credentials?.baseUrl ?? existing?.baseUrl;
  const deployment = credentials?.deployment ?? existing?.deployment;
  const shouldMutateStoredState =
    credentials == null ||
    ((credentials.apiKey ?? undefined) === (existing?.apiKey ?? undefined) &&
      (credentials.authToken ?? undefined) === (existing?.authToken ?? undefined) &&
      (credentials.baseUrl ?? undefined) === (existing?.baseUrl ?? undefined) &&
      (credentials.deployment ?? undefined) === (existing?.deployment ?? undefined));

  try {
    if (existing?.custom || host.isCustomProvider(name)) {
      const probe = await probeCustomProvider({
        kind: existing?.kind,
        adapter: existing?.adapter,
        baseUrl: baseUrl ?? '',
        apiKey,
        authToken,
        headers: existing?.headers,
      });
      return probe.success
        ? { success: true, state: 'detected', scope: 'catalog' }
        : { success: false, error: probe.error };
    }
    const builtinAcpSpec = BUILTIN_ACP_CLI_BY_PROVIDER.get(name);
    if (builtinAcpSpec) {
      const adapter = new BuiltinAcpCliProvider(
        { name, baseUrl: '', authToken: authToken || `cli:${name}:detected`, disabled: false },
        builtinAcpSpec,
      );
      const verdict = await adapter.verifyConnection();
      if (!verdict.ok) {
        return {
          success: false,
          error: verdict.error ?? `${builtinAcpSpec.label} verification failed.`,
        };
      }
      return { success: true, state: 'verified' };
    }
    switch (name) {
      case 'claude': {
        // Claude Code subscription is verified by confirming the official CLI is
        // logged in. We never validate a raw token against the API — the CLI owns
        // auth and runs every request, keeping us compliant with Anthropic's terms.
        const claudeBin = whichBinary('claude');
        if (!claudeBin) {
          return {
            success: false,
            error: 'Claude Code CLI (claude) was not found on PATH. Install it, then reconnect.',
          };
        }
        if (!detectClaudeCodeLogin()) {
          return {
            success: false,
            error:
              'No Claude Code login material was detected. Run "claude login" in your terminal, then check again.',
          };
        }
        if (!(await probeCliConnection(claudeBin, 'claude'))) {
          return {
            success: true,
            state: 'detected',
            error:
              'Claude Code CLI was found on PATH with login material but did not pass its connection probe. The local login may be expired, unavailable, or the CLI installation may be broken.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'grok': {
        const grokBin = whichBinary('grok');
        if (!grokBin) {
          return {
            success: false,
            error: 'Grok Build CLI (grok) was not found on PATH. Install it, then reconnect.',
          };
        }
        if (!detectGrokCLILogin()) {
          return {
            success: false,
            error:
              'No Grok Build login material was detected. Install the grok CLI, run "grok login", then check again.',
          };
        }
        if (!(await probeCliConnection(grokBin, 'grok'))) {
          return {
            success: true,
            state: 'detected',
            error:
              'Grok Build CLI was found on PATH with login material but did not pass its connection probe. The local login may be expired, unavailable, or the CLI installation may be broken.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'codebuddy': {
        const cbBin = whichBinary('codebuddy');
        if (!cbBin) {
          return {
            success: false,
            error: 'CodeBuddy CLI (codebuddy) was not found on PATH. Install it, then reconnect.',
          };
        }
        if (!detectCodeBuddyCLILogin()) {
          return {
            success: false,
            error:
              'No CodeBuddy login material was detected. Complete the interactive `codebuddy` login, then check again.',
          };
        }
        if (!(await probeCliConnection(cbBin, 'codebuddy'))) {
          return {
            success: true,
            state: 'detected',
            error:
              'CodeBuddy CLI was found on PATH with login material but did not pass its connection probe. The local login may be expired, unavailable, or the CLI installation may be broken.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'workbuddy-desktop': {
        const app = locateWorkBuddyDesktopApp();
        if (!app) {
          return {
            success: false,
            error:
              'WorkBuddy AI is not installed. Install the desktop app (or set ' +
              'WORKBUDDY_DESKTOP_APP_PATH to its install root), then check again.',
          };
        }
        const wbRuntime = resolveWorkBuddyDesktopRuntime(app);
        if (!wbRuntime) {
          return {
            success: false,
            error:
              'WorkBuddy AI is installed but its bundled runtime is missing. ' +
              'Reinstall the desktop app, then check again.',
          };
        }
        const resourcesDir = dirname(dirname(wbRuntime.cliDir));
        const appAsarPath = join(resourcesDir, 'app.asar');
        const daemonEntryPath = join(resourcesDir, 'app.asar', 'main', 'daemon-app-server-entry.js');
        if (!existsSync(appAsarPath) && !existsSync(daemonEntryPath)) {
          return {
            success: false,
            error:
              'WorkBuddy AI is installed but its desktop daemon bundle (app.asar) is missing. ' +
              'Reinstall the desktop app, then check again.',
          };
        }
        if (!existsSync(wbRuntime.configDir)) {
          return {
            success: false,
            error:
              `WorkBuddy AI is installed, but no login profile directory was found at ${wbRuntime.configDir}. ` +
              'Open WorkBuddy AI and sign in once, then check again.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'deepai-code': {
        const install = locateDeepAiCodeInstall();
        if (!install) {
          return {
            success: false,
            error:
              'DeepAI Code is not installed. Install the DeepAI Code desktop app, sign in once inside the app, then check again.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'capy': {
        if (!apiKey?.trim()) {
          return {
            success: false,
            error:
              'No Capy API key yet. Mint a capy_… key in Capy → Settings → API ' +
              '(https://docs.capy.ai/api-reference/authentication) and paste it here.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'antigravity': {
        const agyBin = whichBinary('agy');
        if (!agyBin) {
          return {
            success: false,
            error: 'Antigravity CLI (agy) was not found on PATH. Install it, then reconnect.',
          };
        }
        if (!detectAntigravityCLILogin()) {
          return {
            success: false,
            error:
              'No Antigravity login material was detected. Install agy, run "agy login", then check again.',
          };
        }
        if (!(await probeCliConnection(agyBin, 'antigravity'))) {
          return {
            success: true,
            state: 'detected',
            error:
              'Antigravity CLI was found on PATH with login material but did not pass its connection probe. The local login may be expired, unavailable, or the CLI installation may be broken.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'cursor': {
        // Subscription CLI harness — no API key; the logged-in cursor-agent
        // binary authenticates itself.
        const cursorBin = whichBinary('cursor-agent');
        if (!cursorBin) {
          return {
            success: false,
            error: 'Cursor CLI (cursor-agent) was not found on PATH. Install it, then reconnect.',
          };
        }
        if (!detectCursorCLILogin()) {
          return {
            success: false,
            error:
              'No Cursor login material was detected. Install cursor-agent, run "cursor-agent login", then check again.',
          };
        }
        if (!(await probeCliConnection(cursorBin, 'cursor'))) {
          return {
            success: true,
            state: 'detected',
            error:
              'Cursor CLI was found on PATH with login material but did not pass its connection probe. The local login may be expired, unavailable, or the CLI installation may be broken.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'qoder': {
        // CLI harness — no API key; qodercli's PAT or /login session authenticates.
        const qoderBin = whichBinary('qodercli');
        if (!qoderBin) {
          return {
            success: false,
            error: 'Qoder CLI (qodercli) was not found on PATH. Install it, then reconnect.',
          };
        }
        if (!detectQoderCliLogin()) {
          return {
            success: false,
            error:
              'No Qoder login material was detected. Run "qodercli" then /login, or set QODER_PERSONAL_ACCESS_TOKEN, then check again.',
          };
        }
        if (!(await probeCliConnection(qoderBin, 'qoder'))) {
          return {
            success: true,
            state: 'detected',
            error:
              'Qoder CLI was found on PATH with login material but did not pass its connection probe. The local login may be expired, unavailable, or the CLI installation may be broken.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'hermes': {
        // CLI harness — the local ~/.hermes profile owns the login and keys.
        const hermesBin = whichBinary('hermes');
        if (!hermesBin) {
          return {
            success: false,
            error: 'Hermes Agent CLI (hermes) was not found on PATH. Install it, then reconnect.',
          };
        }
        if (!detectHermesCliLogin()) {
          return {
            success: false,
            error:
              'No Hermes setup material was detected. Run "hermes setup --portal", or configure ~/.hermes/config.yaml, then check again.',
          };
        }
        if (!(await probeCliConnection(hermesBin, 'hermes'))) {
          return {
            success: true,
            state: 'detected',
            error:
              'Hermes Agent CLI was found on PATH with setup material but did not pass its connection probe. The local profile may be incomplete, or the CLI installation may be broken.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'devin': {
        const devinBin = whichBinary('devin');
        if (!devinBin) {
          return {
            success: false,
            error: 'Devin CLI (devin) was not found on PATH. Install it, then reconnect.',
          };
        }
        if (!detectDevinCLILogin()) {
          return {
            success: false,
            error:
              'No Devin login material was detected. Install devin, run "devin auth login", then check again.',
          };
        }
        if (!(await probeCliConnection(devinBin, 'devin'))) {
          return {
            success: true,
            state: 'detected',
            error:
              'Devin CLI was found on PATH with login material but did not pass its connection probe. The local login may be expired, unavailable, or the CLI installation may be broken.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'freebuff': {
        // Use the same multi-account/reference discovery as actual execution;
        // never extract a CLI token merely to decide whether setup exists.
        if (!discoverFreebuffAccounts().length) {
          return {
            success: false,
            error:
              'Freebuff CLI login material was not found. Run "freebuff login" in your terminal, then reconnect.',
          };
        }
        const isolation = await ensureFreebuffRuntimeReady();
        if (!isolation.available) {
          return {
            success: false,
            error:
              isolation.reason ?? 'Freebuff mandatory Linux bubblewrap runtime is unavailable.',
          };
        }
        const runtime = new FreebuffProvider({
          name: 'freebuff',
          authToken: authToken || 'cli:freebuff:detected',
          baseUrl: '',
          disabled: false,
        });
        const models = await runtime.refreshModels(true);
        if (!runtime.isAvailable()) {
          return {
            success: false,
            error:
              runtime.getModelDiscoveryError() ??
              'Freebuff native CLI executable or login is unavailable.',
          };
        }
        // Authentication belongs to the CLI account/runtime, not to the
        // optional entitlement catalog. Keep a valid login connected when a
        // catalog request is temporarily unavailable; the model picker can
        // show the discovery error and retry independently.
        if (
          !runtime.getModelDiscoveryError() &&
          models.some((model) => model.apiModelId?.startsWith('freebuff/catalog-'))
        ) {
          return { success: true, state: 'verified', scope: 'catalog' };
        }
        return {
          success: true,
          state: 'verified',
          scope: 'account',
        };
      }
      case 'omnirush': {
        const omnirushBin = whichBinary('omnirush');
        if (!omnirushBin) {
          return {
            success: false,
            error: 'Omnirush CLI (omnirush) was not found on PATH. Install it, then reconnect.',
          };
        }
        if (!detectOmnirushCLILogin()) {
          return {
            success: false,
            error:
              'No Omnirush login material was detected. Run `omnirush login` in your terminal, then check again.',
          };
        }
        if (!(await probeCliConnection(omnirushBin, 'omnirush'))) {
          return {
            success: true,
            state: 'detected',
            error:
              'Omnirush CLI was found on PATH with login material but its `whoami` probe failed. The session may be expired or the CLI may be unable to reach Omnirush.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'opencode': {
        const opencodeBin = whichBinary('opencode');
        if (!opencodeBin) {
          return {
            success: false,
            error:
              'OpenCode CLI (opencode) was not found on PATH or in ~/.opencode/bin. Install it from https://opencode.ai, then reconnect.',
          };
        }
        if (!detectOpenCodeCLILogin()) {
          return {
            success: false,
            error:
              'No OpenCode login material was detected. Run "opencode auth login" in your terminal, then check again.',
          };
        }
        if (!(await probeCliConnection(opencodeBin, 'opencode'))) {
          return {
            success: true,
            state: 'detected',
            error:
              'OpenCode CLI was found on PATH with login material but its `models` probe failed. The CLI may be unable to reach its catalog; the login may be expired or the installation broken.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'codebuff': {
        if (!apiKey) return { success: false, error: 'Missing Codebuff API key' };
        const response = await fetch('https://www.codebuff.com/api/v1/me?fields=id,email', {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(10_000),
        });
        if (response.ok) return { success: true, state: 'verified' };
        return {
          success: false,
          error: safeVerificationHttpError(response.status, 'Codebuff account verification'),
        };
      }
      case 'hoplite': {
        // Hoplite is a cloud async-agent control plane, not a chat API. Its
        // organization-scoped key is proven against the live project catalog
        // (/api/projects); delegation itself is a later release.
        if (!apiKey) return { success: false, error: 'Missing Hoplite API key' };
        const response = await fetch('https://api.hoplite.sh/api/projects', {
          headers: {
            'X-Api-Key': apiKey,
            'Content-Type': 'application/json',
            'User-Agent': 'Koryphaios/1.0',
          },
          signal: AbortSignal.timeout(10_000),
        });
        if (response.ok) return { success: true, state: 'verified', scope: 'catalog' };
        const body = (await response.text().catch(() => '')).slice(0, 200);
        if (response.status === 401 || response.status === 403) {
          return {
            success: false,
            error: `Hoplite rejected this API key (HTTP ${response.status}). Create an organization API key (hop_…) in app.hoplite.sh organization settings, then reconnect.${body ? ` Hoplite said: ${body}` : ''}`,
          };
        }
        return {
          success: false,
          error: `${safeVerificationHttpError(response.status, 'Hoplite connection verification')}${body ? ` Body: ${body}` : ''}`,
        };
      }
      case 'anthropic': {
        if (!apiKey && !authToken) return { success: false, error: 'Missing apiKey or authToken' };
        const { headers } = buildAuthHeaders(name, { apiKey, authToken });
        const url =
          getVerifyUrl(name, undefined, { apiKey, authToken }) ||
          `${PROVIDER_BASE_URLS.anthropic}/models`;
        const res = await verifyModelCatalogWithStatus(url, { method: 'GET', headers }, 'openai');
        if (res.success) return { success: true };
        if (res.status === 401 && shouldMutateStoredState) {
          host.markKeyInvalid(name, res.error ?? 'Unauthorized');
          host.disableProvider(name);
        }
        return { success: false, error: res.error };
      }
      case 'openai':
        return verifyBearerGet('https://api.openai.com/v1/models', apiKey);
      case 'bob': {
        const token = apiKey?.trim() || authToken?.trim();
        if (!token) {
          return {
            success: false,
            error: 'Missing IBM Bob API key. Create one at https://bob.ibm.com/.',
          };
        }
        const base = baseUrl?.trim() || providerDefaultBaseUrl('bob') || BOB_BASE_URL;
        const url = `${base.replace(/\/?$/, '')}/model/info`;
        const headers = await bobVerificationHeaders(token, base, existing?.headers);
        const res = await verifyModelCatalogWithStatus(url, { method: 'GET', headers }, 'litellm');
        if (res.success) return { success: true, state: 'verified', scope: 'catalog' };
        if (res.status === 402) {
          return {
            success: false,
            error:
              'IBM Bob rejected the request (HTTP 402). A General API key needs a team ID: Kory reads it from /admin/v1/profile, or set BOB_TEAM_ID (or x-team-id in the provider headers), or create an Inference key at https://bob.ibm.com/.',
          };
        }
        return { success: false, error: res.error ?? 'IBM Bob verification failed.' };
      }
      case 'codex-auth': {
        // Codex Auth is Koryphaios' own direct ChatGPT plan connection. Verify
        // the stored credentials and the signed-in account's /v1/models catalog
        // without running Codex or its app-server. Any other marker is stale.
        if (authToken !== CHATGPT_DIRECT_AUTH_MARKER) {
          return {
            success: false,
            error:
              'Codex Auth now uses the direct ChatGPT plan connection. Sign in with ChatGPT from Settings.',
          };
        }
        if (!hasChatgptDirectConnection()) {
          return {
            success: false,
            error:
              'The ChatGPT plan connection is not signed in with ChatGPT plan usage. Sign in again from Settings.',
          };
        }
        try {
          try {
            const { accessToken } = await getChatgptDirectAccessToken();
            await fetchChatgptDirectModels(accessToken);
          } catch (error: unknown) {
            const unauthorized =
              error instanceof ChatgptDirectAuthError &&
              !error.transient &&
              /HTTP 401/.test(error.message);
            if (!unauthorized) throw error;
            const { accessToken } = await getChatgptDirectAccessToken({ forceRefresh: true });
            await fetchChatgptDirectModels(accessToken);
          }
          return { success: true, state: 'verified', scope: 'catalog' };
        } catch (error: unknown) {
          return {
            success: false,
            error:
              error instanceof Error
                ? error.message
                : 'Could not verify the ChatGPT plan connection',
          };
        }
      }
      case 'google':
      case 'aistudio': {
        if (!apiKey && !authToken) return { success: false, error: 'Missing apiKey or authToken' };
        // Gemini 3.1 / Thinking: v1beta often required; support ?key= and x-goog-api-key as fallbacks.
        const creds = { apiKey, authToken };
        const tryUrl = (base: string, useHeader: boolean) => {
          const path = `${base.replace(/\/?$/, '')}/models`;
          if (useHeader) {
            const { headers } = buildAuthHeaders(name, creds, { useGeminiHeader: true });
            return verifyModelCatalogWithStatus(path, { method: 'GET', headers }, 'gemini');
          }
          const urlWithKey = `${path}?key=${encodeURIComponent(apiKey!)}`;
          return verifyModelCatalogWithStatus(
            urlWithKey,
            {
              method: 'GET',
              headers: { 'Content-Type': 'application/json', 'User-Agent': 'Koryphaios/1.0' },
            },
            'gemini',
          );
        };
        let result = await tryUrl(GEMINI_V1BETA_BASE, false);
        if (result.success) return { success: true };
        if (result.status === 401 && shouldMutateStoredState) {
          host.markKeyInvalid(name, result.error ?? 'Unauthorized');
          host.disableProvider(name);
          return { success: false, error: result.error };
        }
        if (result.status === 404) {
          result = await tryUrl(GEMINI_V1BETA_BASE, true);
          if (result.success) return { success: true };
          result = await tryUrl(GEMINI_V1_BASE, false);
          if (result.success) {
            try {
              const { getDb } = require('../db');
              getDb()
                .prepare(
                  'INSERT OR REPLACE INTO provider_endpoint_override (provider, base_url, updated_at) VALUES (?, ?, ?)',
                )
                .run(name, GEMINI_V1_BASE, Date.now());
            } catch (err: unknown) {
              serverLog.debug(
                { err: err instanceof Error ? err.message : String(err) },
                'Failed to persist Gemini v1 endpoint override (DB not initialized)',
              );
              // DB not initialized
            }
            return { success: true };
          }
        }
        return { success: false, error: result.error };
      }
      case 'copilot': {
        const token = authToken;
        if (!token) return { success: false, error: 'GitHub Copilot token not found' };
        const bearer = await exchangeGitHubTokenForCopilotAsync(token);
        if (!bearer)
          return { success: false, error: 'Failed to exchange GitHub token for Copilot bearer' };
        return verifyModelCatalog(
          'https://api.githubcopilot.com/models',
          {
            headers: {
              Authorization: `Bearer ${bearer}`,
              'Editor-Version': 'vscode/1.100.0',
              'Editor-Plugin-Version': 'copilot-chat/0.27.0',
              'Copilot-Integration-Id': 'vscode-chat',
              'User-Agent': 'Koryphaios/1.0',
            },
          },
          'openai',
        );
      }
      case 'notion': {
        if (!apiKey)
          return { success: false, error: 'Notion requires a Personal Access Token (PAT)' };
        // POST /agents/query is the documented discovery surface: 200 proves
        // the PAT authenticates; the body is kept minimal for a cheap probe.
        try {
          const response = await fetch(`${NOTION_BASE_URL}/agents/query`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Notion-Version': NOTION_API_VERSION,
              'Content-Type': 'application/json',
              'User-Agent': 'Koryphaios/1.0',
            },
            body: JSON.stringify({ page_size: 1 }),
            signal: AbortSignal.timeout(5_000),
          });
          if (!response.ok)
            return { success: false, error: safeVerificationHttpError(response.status) };
          return { success: true };
        } catch {
          return { success: false, error: 'Provider verification failed safely.' };
        }
      }
      case 'openrouter':
        return verifyModelCatalog(
          'https://openrouter.ai/api/v1/models',
          {
            headers: {
              Authorization: `Bearer ${apiKey}`,
              ...withOpenRouterAttribution(),
            },
          },
          'openai',
        );
      case 'github-models': {
        const token = apiKey || authToken;
        if (!token) return { success: false, error: 'Missing GitHub token' };
        return verifyGitHubModelsCatalog(token);
      }
      case 'gitlab': {
        // No catalog or identity endpoint also proves Duo entitlement, so the
        // chat endpoint is the only honest probe.
        const probe = await verifyGitLabDuoAccess({
          ...(existing ?? { name: 'gitlab' }),
          name: 'gitlab',
          apiKey,
          authToken,
          baseUrl,
          disabled: false,
        } as ProviderConfig);
        return probe.success ? { success: true, state: 'verified', scope: 'endpoint' } : probe;
      }
      case 'kimicode': {
        const resolvedToken = await resolveKimiCodeAccessToken(authToken ?? apiKey ?? null);
        if (!resolvedToken) return { success: false, error: 'Missing authToken' };
        const base = baseUrl?.replace(/\/+$/, '') || 'https://api.kimi.com/coding/v1';
        return verifyModelCatalog(
          `${base}/models`,
          {
            method: 'GET',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${resolvedToken}`,
            },
          },
          'openai',
        );
      }
      case 'mistral':
        return verifyBearerGet('https://api.mistral.ai/v1/models', apiKey);
      case 'workbuddy':
        // TokenHub gateway: GET /v1/models is the documented low-cost probe
        // (an invalid key returns 401 gateway_error on every endpoint).
        return verifyBearerGet('https://tokenhub-intl.tencentcloudmaas.com/v1/models', apiKey);
      case 'groq':
        return verifyBearerGet('https://api.groq.com/openai/v1/models', apiKey);
      case 'deepgram':
        if (!apiKey) return { success: false, error: 'Missing API key' };
        return verifyCapabilityGet(
          `${(baseUrl || 'https://api.deepgram.com/v1').replace(/\/$/, '')}/projects`,
          { Authorization: `Token ${apiKey}` },
        );
      case 'assemblyai':
        if (!apiKey) return { success: false, error: 'Missing API key' };
        return verifyCapabilityGet(
          `${(baseUrl || 'https://api.assemblyai.com/v2').replace(/\/$/, '')}/account`,
          { Authorization: apiKey },
        );
      case 'xai':
        return verifyBearerGet('https://api.x.ai/v1/models', apiKey);
      case 'azure': {
        if (!apiKey && !authToken) return { success: false, error: 'Missing apiKey or authToken' };
        if (apiKey && authToken) {
          return {
            success: false,
            error:
              'Azure OpenAI accepts either an API key or a Microsoft Entra bearer token, not both. Disconnect the existing credential before switching auth modes.',
          };
        }
        if (!baseUrl) return { success: false, error: 'Missing baseUrl' };
        if (!deployment) {
          return {
            success: false,
            error:
              'Azure OpenAI requires the deployment name you created. A base model id is not a deployment.',
          };
        }
        const trimmed = baseUrl.replace(/\/+$/, '');
        const headers: Record<string, string> = {};
        if (apiKey) headers['api-key'] = apiKey;
        if (authToken) headers.Authorization = `Bearer ${authToken}`;
        const catalog = await verifyModelCatalog(
          `${trimmed}/openai/models?api-version=2024-10-21`,
          { headers },
          'openai',
        );
        // The data-plane model catalog can validate the resource credential,
        // but it cannot prove that the user-entered deployment exists. Keep
        // the adapter usable while reporting the deployment as detected,
        // never verified, until an actual inference succeeds.
        return catalog.success ? { success: true, state: 'detected' } : catalog;
      }
      case 'local': {
        if (!baseUrl) return { success: false, error: 'Missing baseUrl' };
        const trimmed = baseUrl.replace(/\/+$/, '');
        return verifyModelCatalog(`${trimmed}/models`, undefined, 'openai');
      }
      case 'ollama': {
        if (!baseUrl)
          return { success: false, error: 'Missing baseUrl (e.g. http://localhost:11434)' };
        const trimmed = baseUrl.replace(/\/+$/, '');
        return verifyModelCatalog(`${trimmed}/api/tags`, undefined, 'ollama');
      }
      case 'bedrock': {
        const hasStoredAwsCreds = !!(existing?.apiKey && existing?.authToken);
        if (!host.hasBedrockEnvironment() && !hasStoredAwsCreds) {
          return {
            success: false,
            error:
              'No AWS credential source detected on this system. Enter an access key ID and secret access key, or configure the AWS CLI.',
          };
        }
        const provider = new BedrockProvider({
          ...(existing ?? { name: 'bedrock' }),
          name: 'bedrock',
          disabled: false,
        } as ProviderConfig);
        return provider.verifyAccess();
      }
      case 'vertexai':
        if (!apiKey)
          return {
            success: false,
            error:
              'Vertex AI requires an explicit API key (set GOOGLE_VERTEX_AI_API_KEY or add apiKey in settings)',
          };
        return verifyVertexExpressKey(apiKey);
      case 'codex': {
        const codexBin = whichBinary('codex');
        if (!codexBin) {
          return {
            success: false,
            error: 'Codex CLI (codex) was not found on PATH. Install it, then reconnect.',
          };
        }
        if (
          !detectCodexCLILogin() &&
          !discoverCliAccounts().some((account) => account.provider === 'codex')
        ) {
          return {
            success: false,
            error:
              'No Codex CLI login material was detected. Run "codex login" in your terminal, then check again.',
          };
        }
        if (!(await probeCliConnection(codexBin, 'codex'))) {
          return {
            success: true,
            state: 'detected',
            error:
              'Codex CLI was found on PATH with login material but did not pass its connection probe. The local login may be expired, unavailable, or the CLI installation may be broken.',
          };
        }
        return { success: true, state: 'verified' };
      }
      case 'ccode': {
        const token = apiKey?.trim() || authToken?.trim();
        if (!token) {
          return {
            success: false,
            error: 'Missing CCode API key (create one at https://app.ccode.si/keys)',
          };
        }
        // `/models` is entitlement-filtered and is legitimately empty on a
        // valid Free-plan key, so it cannot prove or disprove authentication.
        // `/key` is the provider's authenticated key-metadata endpoint: a
        // 200 with a plan/credits object proves the credential without
        // treating the empty external catalog as a broken key.
        const base = baseUrl?.trim() || providerDefaultBaseUrl(name);
        if (!base) return { success: false, error: 'Missing CCode base URL' };
        return verifyCCodeKey(`${base.replace(/\/?$/, '')}/key`, token);
      }
      case 'opencodezen': {
        if (!apiKey)
          return { success: false, error: 'Missing API key (get one at opencode.ai/auth)' };
        const base = 'https://opencode.ai/zen/v1';
        return verifyBearerGet(`${base}/models`, apiKey);
      }
      case 'opencodego': {
        if (!apiKey)
          return {
            success: false,
            error: 'Missing API key — subscribe to OpenCode Go at opencode.ai/auth',
          };
        const base = 'https://opencode.ai/zen/go/v1';
        return verifyBearerGet(`${base}/models`, apiKey);
      }
      case 'llamacpp': {
        const url = baseUrl ?? LLAMACPP_DEFAULT;
        if (!url)
          return { success: false, error: 'Missing baseUrl (e.g. http://127.0.0.1:8080/v1)' };
        return verifyModelCatalog(`${url.replace(/\/v1\/?$/, '')}/v1/models`, undefined, 'openai');
      }
      case 'lmstudio': {
        const url = baseUrl ?? LMSTUDIO_DEFAULT;
        if (!url)
          return { success: false, error: 'Missing baseUrl (e.g. http://localhost:1234/v1)' };
        return verifyModelCatalog(`${url.replace(/\/v1\/?$/, '')}/v1/models`, undefined, 'openai');
      }
      case 'azurecognitive': {
        if (!apiKey) return { success: false, error: 'Missing API key' };
        if (!baseUrl)
          return {
            success: false,
            error: 'Missing baseUrl (e.g. https://YOUR_RESOURCE.cognitiveservices.azure.com)',
          };
        if (!deployment) {
          return {
            success: false,
            error:
              'Azure Cognitive requires the deployment name you created. A base model id is not a deployment.',
          };
        }
        const trimmed = baseUrl.replace(/\/+$/, '');
        const catalog = await verifyModelCatalog(
          `${trimmed}/openai/models?api-version=2024-10-21`,
          { headers: { 'api-key': apiKey } },
          'openai',
        );
        return catalog.success ? { success: true, state: 'detected' } : catalog;
      }
      case 'sapai': {
        if (!apiKey && !authToken) {
          return { success: false, error: 'Missing SAP service key JSON or bearer token' };
        }
        return verifySapAiConnection({
          ...(existing ?? { name: 'sapai' }),
          name: 'sapai',
          apiKey,
          authToken,
          baseUrl,
          deployment,
          disabled: false,
        } as ProviderConfig);
      }
      case 'zai': {
        // Z.AI: https://api.z.ai/api/paas/v4 (Standard) or .../api/coding/paas/v4 (Coding Plan) or open.bigmodel.cn (China)
        if (!apiKey) return { success: false, error: 'Missing API key' };
        const base = baseUrl?.replace(/\/+$/, '') ?? 'https://api.z.ai/api/paas/v4';
        return verifyHttp(`${base}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: 'glm-4.5',
            messages: [{ role: 'user', content: 'Hi' }],
            max_tokens: 1,
          }),
        });
      }
      default: {
        // Dedicated non-chat backends (media, retrieval, memory) verify
        // against their own adapter endpoint. The OpenAI-compatible
        // `/models` probe below would fail for all of them, because none
        // publishes a chat-completions surface, and reporting that as a
        // broken credential would be a lie.
        const capabilityAdapter = getCapabilityAdapter(name);
        if (capabilityAdapter) {
          const resolved = resolveCapabilityConfig(capabilityAdapter, {
            apiKey,
            authToken,
            baseUrl,
          });
          const outcome = await capabilityAdapter.verify(resolved);
          if (outcome.ok) return { success: true, state: 'verified' };
          return {
            success: false,
            state: 'failed',
            error: outcome.error ?? `${name} verification failed.`,
          };
        }

        const defaultBase = providerDefaultBaseUrl(name);
        // A configured base URL that is present but blank (the Settings UI and
        // the shipped koryphaios.json both write `""`) must fall back to the
        // provider's own default. `??` treats "" as a real value, which
        // silently produced "Unsupported provider" for every built-in
        // OpenAI-compatible provider whose default URL is known.
        const effectiveBase = baseUrl?.trim() || defaultBase;
        const effectiveApiKey = apiKey?.trim() || authToken?.trim();

        // Universal OpenAI-compatible verification
        if (effectiveBase && effectiveApiKey) {
          return verifyBearerGet(`${effectiveBase.replace(/\/?$/, '')}/models`, effectiveApiKey);
        }

        if (effectiveBase) return { success: false, error: 'Missing API key' };
        return { success: false, error: `Unsupported provider: ${name}` };
      }
    }
  } catch (err: unknown) {
    return { success: false, error: 'Provider verification failed safely.' };
  }
}
