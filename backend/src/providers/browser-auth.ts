// Browser-based auth strategies for providers that connect via OAuth / device
// code / CLI-login detection (Copilot, Codex, KimiCode, Claude, Grok, Antigravity).
//
// Previously these lived as two central `switch (name)` blocks inside
// routes/v1/providers.ts (startBrowserAuth and completeBrowserAuth). Adding a
// browser-auth provider meant editing both switches plus the
// BrowserAuthProvider union. Now each provider is a self-contained
// BrowserAuthStrategy object registered in BROWSER_AUTH_STRATEGIES, and the
// route dispatches by map lookup. Adding a provider is one new strategy + one
// map entry.

import { serverLog } from '../logger';
import { getContext } from '../context';
import { wsManager } from '../ws/ws-manager';
import { PROJECT_ROOT } from '../runtime/paths';
import { syncProviderConfigsToConfig } from '../runtime/config';
import { startCopilotDeviceAuth } from './copilot';
import {
  CHATGPT_DIRECT_AUTH_MARKER,
  hasChatgptDirectPlanUsage,
  isChatgptDirectLoginAttempt,
  pollChatgptDirectLogin,
  releaseChatgptDirectLogin,
  startChatgptDirectAuth,
} from './chatgpt-direct-auth';
import { clearKimiCodeAuthState, startKimiCodeDeviceAuth } from './kimicode-auth';
import {
  createManagedCliAccount,
  getManagedCliAccount,
  listManagedCliAccounts,
} from './managed-cli-accounts';
import { invalidateProviderAccountsCache } from './provider-accounts';
import {
  detectClaudeCodeLogin,
  createClaudeCLIAuthMarker,
  clearCachedToken,
  detectGrokCLILogin,
  createGrokCLIAuthMarker,
  detectAntigravityCLILogin,
  createAntigravityCLIAuthMarker,
  detectCodeBuddyCLILogin,
  createCodeBuddyCLIAuthMarker,
  detectOpenCodeCLILogin,
  createOpenCodeCLIAuthMarker,
} from './auth-utils';
import type { ProviderName } from '@koryphaios/shared';

export type BrowserAuthProvider =
  | 'copilot'
  | 'codex-auth'
  | 'kimicode'
  | 'claude'
  | 'grok'
  | 'antigravity'
  | 'codebuddy'
  | 'opencode';

const BROWSER_AUTH_PROVIDER_NAMES: ReadonlySet<BrowserAuthProvider> = new Set([
  'copilot',
  'codex-auth',
  'kimicode',
  'claude',
  'grok',
  'antigravity',
  'codebuddy',
  'opencode',
]);

export function isBrowserAuthProvider(name: string): name is BrowserAuthProvider {
  return BROWSER_AUTH_PROVIDER_NAMES.has(name as BrowserAuthProvider);
}

export interface AuthResult {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: string;
  /**
   * The request was well-formed and the flow is simply not finished yet (the
   * user has not approved the browser/device login, or the CLI has not written
   * its login material). This is a normal waiting state, not a failure, so the
   * route answers `200 { ok: false, pending: true }` instead of an HTTP error.
   */
  pending?: boolean;
}

export interface BrowserAuthOptions {
  addAccount?: boolean;
  label?: string;
  accountId?: string;
  loginId?: string;
}

/**
 * A provider's browser-auth flow. `start` begins the flow (device code,
 * CLI-login probe); `complete` finalizes it after the user approves.
 */
export interface BrowserAuthStrategy {
  start(options?: BrowserAuthOptions): Promise<AuthResult>;
  complete(options?: BrowserAuthOptions): Promise<AuthResult>;
}

/** Sync the in-memory provider configs back to koryphaios.json (no-op in tests). */
function syncProviderConfigsSafely(): void {
  if (process.env.NODE_ENV === 'test') return;
  syncProviderConfigsToConfig(PROJECT_ROOT, getContext().providers.getConfigs());
}

// ─── Codex Auth (direct ChatGPT plan) helpers ───────────────────────────────

function broadcastCodexAuthStatus(): void {
  try {
    const { providers } = getContext();
    wsManager?.broadcast({
      type: 'provider.status',
      payload: { providers: providers.getStatus() },
      timestamp: Date.now(),
    });
  } catch {
    /* wsManager may be uninitialized in unit tests */
  }
}

async function completeDirectChatgptLogin(loginId: string): Promise<AuthResult> {
  const poll = pollChatgptDirectLogin(loginId);
  if (poll.status === 'pending') {
    return { ok: false, pending: true, error: 'ChatGPT sign-in is not complete yet.' };
  }
  if (poll.status === 'error') {
    releaseChatgptDirectLogin(loginId);
    return { ok: false, error: poll.error };
  }
  if (!hasChatgptDirectPlanUsage(poll.record)) {
    releaseChatgptDirectLogin(loginId);
    return {
      ok: false,
      error:
        'ChatGPT sign-in completed, but ChatGPT plan usage was not granted. Sign in again and allow ChatGPT plan usage, or configure another billing path (for example an API key).',
    };
  }
  releaseChatgptDirectLogin(loginId);
  const { providers } = getContext();
  const result = await providers.setCredentials('codex-auth', {
    authToken: CHATGPT_DIRECT_AUTH_MARKER,
  });
  if (!result.success) {
    return { ok: false, error: result.error ?? 'Failed to activate the direct ChatGPT connection' };
  }
  await providers.get('codex-auth')?.refreshModels?.(true);
  syncProviderConfigsSafely();
  broadcastCodexAuthStatus();
  serverLog.info(
    { provider: 'codex-auth', planUsageEnabled: true },
    'ChatGPT plan connection activated',
  );
  return {
    ok: true,
    data: {
      status: 'connected',
      provider: 'codex-auth',
      ...(poll.record.email ? { email: poll.record.email } : {}),
    },
  };
}

// ─── CLI-login strategy factory ─────────────────────────────────────────────
// Claude, Grok, and Antigravity share one shape: detect local CLI login
// material, then store an opt-in marker (the CLI owns the real token). File or
// environment presence is setup evidence, not an authenticated account probe.

function cliLoginStrategy(opts: {
  provider: ProviderName;
  detect: () => boolean;
  marker: () => string;
  startDetectedMessage: string;
  startNotLoggedInMessage: string;
  completeNotLoggedInError: string;
  completeLogLabel: string;
}): BrowserAuthStrategy {
  const {
    provider,
    detect,
    marker,
    startDetectedMessage,
    startNotLoggedInMessage,
    completeNotLoggedInError,
    completeLogLabel,
  } = opts;

  return {
    async start(): Promise<AuthResult> {
      if (detect()) {
        const { providers } = getContext();
        const setResult = await providers.setCredentials(provider, { authToken: marker() });
        if (!setResult.success) {
          return { ok: false, error: setResult.error ?? `Failed to activate ${provider} auth` };
        }
        syncProviderConfigsSafely();
        serverLog.info({ provider }, `${completeLogLabel} CLI login material detected`);
        return {
          ok: true,
          data: { status: 'detected', provider, message: startDetectedMessage },
        };
      }
      serverLog.info({ provider }, `No ${completeLogLabel} CLI login detected`);
      return { ok: true, data: { provider, message: startNotLoggedInMessage } };
    },

    async complete(): Promise<AuthResult> {
      if (provider === 'claude') clearCachedToken('claude-login');
      if (!detect()) {
        return { ok: false, pending: true, error: completeNotLoggedInError };
      }
      const { providers } = getContext();
      const result = await providers.setCredentials(provider, { authToken: marker() });
      if (!result.success) {
        return { ok: false, error: result.error ?? `Failed to activate ${provider} auth` };
      }
      syncProviderConfigsSafely();
      serverLog.info({ provider }, `${completeLogLabel} CLI login material recorded`);
      return { ok: true, data: { status: 'detected', provider } };
    },
  };
}

// ─── Strategy registry ──────────────────────────────────────────────────────

const BROWSER_AUTH_STRATEGIES: Record<BrowserAuthProvider, BrowserAuthStrategy> = {
  copilot: {
    async start(options?: BrowserAuthOptions): Promise<AuthResult> {
      const result = await startCopilotDeviceAuth();
      serverLog.info(
        {
          provider: 'copilot',
          verificationUri: result.verificationUri,
          addAccount: options?.addAccount === true,
        },
        'Browser auth flow started',
      );
      return {
        ok: true,
        data: {
          provider: 'copilot',
          ...result,
          ...(options?.addAccount ? { addAccount: true } : {}),
          ...(options?.label ? { label: options.label } : {}),
        },
      };
    },
    async complete(): Promise<AuthResult> {
      return {
        ok: false,
        pending: true,
        error: 'copilot auth completes automatically after browser approval',
      };
    },
  },

  'codex-auth': {
    async start(): Promise<AuthResult> {
      // Koryphaios' own ChatGPT plan sign-in: it registers itself, stores
      // credentials separately from any Codex CLI login, and later sends turns
      // straight to the Responses API.
      const login = await startChatgptDirectAuth();
      serverLog.info({ provider: 'codex-auth' }, 'ChatGPT plan sign-in started');
      return {
        ok: true,
        // The authorize URL (which can carry an id_token_hint on returning
        // sign-in) stays in the backend; it is never sent to browser storage
        // or logs. The backend already opened the system browser.
        data: {
          provider: 'codex-auth',
          loginId: login.loginId,
          expiresIn: Math.max(60, Math.round((login.expiresAt - Date.now()) / 1000)),
          message:
            'Complete ChatGPT sign-in in your browser. Koryphaios connects automatically after approval.',
        },
      };
    },
    async complete(options?: BrowserAuthOptions): Promise<AuthResult> {
      const loginId = options?.loginId;
      if (!loginId || !isChatgptDirectLoginAttempt(loginId)) {
        return { ok: false, pending: true, error: 'ChatGPT sign-in is not complete yet.' };
      }
      return completeDirectChatgptLogin(loginId);
    },
  },

  kimicode: {
    async start(options?: BrowserAuthOptions): Promise<AuthResult> {
      let targetAccount = options?.accountId ? getManagedCliAccount(options.accountId) : null;
      if (options?.addAccount && !targetAccount) {
        const existingCount = listManagedCliAccounts('kimicode').length;
        targetAccount = createManagedCliAccount({
          provider: 'kimicode',
          label: options.label?.trim() || `Account ${existingCount + 2}`,
        });
      }
      const profileDir = targetAccount?.profileDir;
      if (!profileDir) {
        clearKimiCodeAuthState();
      }
      const result = await startKimiCodeDeviceAuth(profileDir);
      serverLog.info(
        {
          provider: 'kimicode',
          userCode: result.userCode,
          verificationUri: result.verificationUri,
          addAccount: options?.addAccount === true,
        },
        'Browser auth flow started',
      );
      return {
        ok: true,
        data: {
          provider: 'kimicode',
          ...result,
          ...(targetAccount
            ? {
                accountId: targetAccount.id,
                profileDir: targetAccount.profileDir,
                label: targetAccount.label,
                addAccount: true,
              }
            : {}),
        },
      };
    },
    async complete(): Promise<AuthResult> {
      return {
        ok: false,
        pending: true,
        error: 'kimicode auth completes automatically after browser approval',
      };
    },
  },

  claude: cliLoginStrategy({
    provider: 'claude',
    detect: detectClaudeCodeLogin,
    marker: createClaudeCLIAuthMarker,
    startDetectedMessage:
      'Claude Code login material detected locally. Account access remains unverified until the CLI runs.',
    startNotLoggedInMessage:
      'Run "claude login" in your terminal, then click Auth again to connect.',
    completeNotLoggedInError:
      'No Claude Code login material was detected. Run "claude login" in your terminal first.',
    completeLogLabel: 'Claude Code',
  }),

  grok: cliLoginStrategy({
    provider: 'grok',
    detect: detectGrokCLILogin,
    marker: createGrokCLIAuthMarker,
    startDetectedMessage:
      'Grok Build login material detected locally. Account access remains unverified until the CLI runs.',
    startNotLoggedInMessage:
      'Install the grok CLI and run "grok login", then click Auth again to connect.',
    completeNotLoggedInError:
      'No Grok Build login material was detected. Install grok and run "grok login" first.',
    completeLogLabel: 'Grok Build',
  }),

  opencode: cliLoginStrategy({
    provider: 'opencode',
    detect: detectOpenCodeCLILogin,
    marker: createOpenCodeCLIAuthMarker,
    startDetectedMessage:
      'OpenCode login material detected locally. Account access remains unverified until the CLI runs.',
    startNotLoggedInMessage:
      'Install the opencode CLI and run "opencode auth login", then click Auth again to connect.',
    completeNotLoggedInError:
      'No OpenCode login material was detected. Install the opencode CLI and run "opencode auth login" first.',
    completeLogLabel: 'OpenCode',
  }),

  codebuddy: cliLoginStrategy({
    provider: 'codebuddy',
    detect: detectCodeBuddyCLILogin,
    marker: createCodeBuddyCLIAuthMarker,
    startDetectedMessage:
      'CodeBuddy CLI login material detected locally. Account access remains unverified until the CLI runs.',
    startNotLoggedInMessage:
      'Complete the interactive `codebuddy` login, then click Auth again. Note: the international endpoint (www.codebuddy.ai) is currently banned upstream — run `CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT=internal codebuddy` to log in against the reachable endpoint.',
    completeNotLoggedInError:
      'No CodeBuddy CLI login material was detected. Complete the interactive `codebuddy` login first.',
    completeLogLabel: 'CodeBuddy',
  }),

  antigravity: cliLoginStrategy({
    provider: 'antigravity',
    detect: detectAntigravityCLILogin,
    marker: createAntigravityCLIAuthMarker,
    startDetectedMessage:
      'Antigravity login material detected locally. Account access remains unverified until the CLI runs.',
    startNotLoggedInMessage:
      'Install the agy CLI and run "agy login", then click Auth again to connect.',
    completeNotLoggedInError:
      'No Antigravity login material was detected. Install agy and run "agy login" first.',
    completeLogLabel: 'Antigravity',
  }),
};

// ─── Public dispatchers ─────────────────────────────────────────────────────

export async function startBrowserAuth(
  name: BrowserAuthProvider,
  options?: BrowserAuthOptions,
): Promise<AuthResult> {
  try {
    return await BROWSER_AUTH_STRATEGIES[name].start(options);
  } catch (error: unknown) {
    serverLog.error(
      { provider: name, error: error instanceof Error ? error.message : String(error) },
      'Failed to start browser auth flow',
    );
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to start auth flow',
    };
  }
}

export async function completeBrowserAuth(
  name: BrowserAuthProvider,
  options?: BrowserAuthOptions,
): Promise<AuthResult> {
  try {
    return await BROWSER_AUTH_STRATEGIES[name].complete(options);
  } catch (error: unknown) {
    serverLog.error(
      { provider: name, error: error instanceof Error ? error.message : String(error) },
      'Failed to complete browser auth flow',
    );
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to complete auth flow',
    };
  }
}
