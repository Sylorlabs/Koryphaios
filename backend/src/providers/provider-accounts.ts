/**
 * Unified provider account store & synchronous status cache.
 *
 * Bridges all three account models behind one consistent list/lookup surface:
 *  - Saved API-key / endpoint accounts (encrypted in `user_credentials`)
 *  - OAuth / browser-auth accounts (`copilot`, `codex-auth`, `kimicode`)
 *  - CLI harness accounts (auto-detected sibling homes + Kory-managed isolated homes)
 *
 * Also keeps an in-memory per-provider summary cache so synchronous status
 * assembly (`assembleProviderStatus`) can publish `accounts` and
 * `activeAccountId` without blocking the event loop on SQLite or disk scans.
 */

import type { ProviderAccountSummary, ProviderConfig } from '@koryphaios/shared';
import { serverLog } from '../logger';
import { createUserCredentialsService, type UserCredential } from '../services';
import { discoverFreebuffAccounts } from './auth-utils';
import { listAllCliAccounts } from './cli-accounts';
import { getCliAccountLabelOverride, getCliAccountSpec } from './managed-cli-accounts';
import { CLI_HARNESS_PROVIDERS, MANAGED_CLI_PROVIDERS, unavailableProviderReason } from './provider-taxonomy';

export const LOCAL_USER_ID = 'local-user';
const credentialsService = createUserCredentialsService();

export type StoredAccountMetadata = {
  accountId?: string;
  label?: string;
  source?: 'saved' | 'oauth';
};

export interface StoredProviderAccount {
  id: string;
  provider: string;
  label: string;
  createdAt: number;
  updatedAt: number;
  hasApiKey: boolean;
  hasAuthToken: boolean;
  hasBaseUrl: boolean;
  source: 'saved' | 'cli-autodetect' | 'cli-managed' | 'oauth';
  active?: boolean;
  email?: string | null;
  plan?: string | null;
  health?: 'ready' | 'expired' | 'unknown';
  profileDir?: string;
  launchCommand?: string;
}

export function readStoredAccountMetadata(credential: UserCredential): StoredAccountMetadata {
  if (!credential.metadata) return {};
  if (typeof credential.metadata === 'object') {
    return credential.metadata as StoredAccountMetadata;
  }
  try {
    return JSON.parse(credential.metadata) as StoredAccountMetadata;
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'provider-accounts: metadata JSON parse failed',
    );
    return {};
  }
}

export function groupStoredCredentials(
  provider: string,
  credentials: UserCredential[],
): StoredProviderAccount[] {
  const grouped = new Map<
    string,
    {
      label: string;
      source: 'saved' | 'oauth';
      createdAt: number;
      updatedAt: number;
      hasApiKey: boolean;
      hasAuthToken: boolean;
      hasBaseUrl: boolean;
    }
  >();

  for (const credential of credentials) {
    const metadata = readStoredAccountMetadata(credential);
    const accountId = metadata.accountId ?? credential.id;
    const existing = grouped.get(accountId) ?? {
      label: metadata.label?.trim() || `${provider} account`,
      source: metadata.source === 'oauth' ? 'oauth' : 'saved',
      createdAt: credential.createdAt,
      updatedAt: credential.lastUsedAt ?? credential.createdAt,
      hasApiKey: false,
      hasAuthToken: false,
      hasBaseUrl: false,
    };

    existing.createdAt = Math.min(existing.createdAt, credential.createdAt);
    existing.updatedAt = Math.max(
      existing.updatedAt,
      credential.lastUsedAt ?? credential.createdAt,
    );
    existing.hasApiKey = existing.hasApiKey || credential.type === 'apiKey';
    existing.hasAuthToken = existing.hasAuthToken || credential.type === 'authToken';
    existing.hasBaseUrl = existing.hasBaseUrl || credential.type === 'baseUrl';

    grouped.set(accountId, existing);
  }

  return [...grouped.entries()]
    .map(([id, account]) => ({
      id,
      provider,
      ...account,
    }))
    .sort((a, b) => a.createdAt - b.createdAt || a.label.localeCompare(b.label));
}

// ─── Synchronous in-memory cache for ProviderInfo status snapshots ───────────

const savedAccountsCache = new Map<string, ProviderAccountSummary[]>();
let cliAccountsCache: {
  at: number;
  byProvider: Map<string, ProviderAccountSummary[]>;
} | null = null;
const CLI_CACHE_TTL_MS = 5_000;

function toSummary(account: StoredProviderAccount): ProviderAccountSummary {
  return {
    id: account.id,
    provider: account.provider,
    label: account.label,
    source: account.source,
    ...(account.active ? { active: true } : {}),
    ...(account.hasApiKey ? { hasApiKey: true } : {}),
    ...(account.hasAuthToken ? { hasAuthToken: true } : {}),
    ...(account.hasBaseUrl ? { hasBaseUrl: true } : {}),
    ...(account.profileDir ? { profileDir: account.profileDir } : {}),
    ...(account.launchCommand ? { launchCommand: account.launchCommand } : {}),
    ...(account.email !== undefined ? { email: account.email } : {}),
    ...(account.plan !== undefined ? { plan: account.plan } : {}),
    ...(account.health !== undefined ? { health: account.health } : {}),
  };
}

function buildCliAccountsIndex(): Map<string, ProviderAccountSummary[]> {
  const byProvider = new Map<string, ProviderAccountSummary[]>();
  const add = (provider: string, item: ProviderAccountSummary) => {
    const list = byProvider.get(provider) ?? [];
    if (
      !list.some(
        (existing) =>
          existing.id === item.id || (item.profileDir && existing.profileDir === item.profileDir),
      )
    ) {
      list.push(item);
      byProvider.set(provider, list);
    }
  };

  for (const acct of listAllCliAccounts()) {
    add(acct.provider, {
      id: acct.id,
      provider: acct.provider,
      label: acct.label,
      source: acct.source,
      hasAuthToken: true,
      ...(acct.profileDir ? { profileDir: acct.profileDir } : {}),
      ...(acct.launchCommand ? { launchCommand: acct.launchCommand } : {}),
      email: acct.email,
      plan: acct.plan,
      health: acct.health,
    });
  }

  for (const fb of discoverFreebuffAccounts()) {
    const override = getCliAccountLabelOverride(fb.id);
    add('freebuff', {
      id: fb.id,
      provider: 'freebuff',
      label: override ?? fb.label,
      source: 'cli-autodetect',
      hasAuthToken: true,
      profileDir: fb.profileDir,
      health: 'ready',
    });
  }

  return byProvider;
}

function getCachedCliAccountsForProvider(provider: string): ProviderAccountSummary[] {
  if (provider === 'codex-auth') return [];
  const now = Date.now();
  if (!cliAccountsCache || now - cliAccountsCache.at > CLI_CACHE_TTL_MS) {
    cliAccountsCache = {
      at: now,
      byProvider: buildCliAccountsIndex(),
    };
  }
  return cliAccountsCache.byProvider.get(provider) ?? [];
}

/** Clear cached CLI and/or saved account summaries so the next read reflects writes immediately. */
export function invalidateProviderAccountsCache(provider?: string): void {
  cliAccountsCache = null;
  if (provider) {
    savedAccountsCache.delete(provider);
  } else {
    savedAccountsCache.clear();
  }
}

/**
 * Synchronous account list for `assembleProviderStatus()`. Never blocks the
 * event loop on SQLite; reads the warmed in-memory cache for saved/OAuth
 * accounts and the short-TTL CLI profile index.
 */
export function getCachedProviderAccounts(
  provider: string,
  activeAccountId?: string,
): ProviderAccountSummary[] {
  const saved = savedAccountsCache.get(provider) ?? [];
  const savedIds = new Set(saved.map((a) => a.id));
  const cli = getCachedCliAccountsForProvider(provider).filter((a) => !savedIds.has(a.id));
  const combined = [...cli, ...saved];
  if (combined.length === 0) return [];

  const resolvedActiveId = activeAccountId ?? combined[0]?.id;

  return combined.map((account) => ({
    ...account,
    active: account.id === resolvedActiveId,
  }));
}

/** Pre-warm the saved-accounts cache from SQLite (called at startup). */
export async function refreshAllProviderAccountsCache(): Promise<void> {
  try {
    const all = await credentialsService.list(LOCAL_USER_ID, { isActive: true });
    const byProvider = new Map<string, UserCredential[]>();
    for (const cred of all) {
      const list = byProvider.get(cred.provider) ?? [];
      list.push(cred);
      byProvider.set(cred.provider, list);
    }
    savedAccountsCache.clear();
    for (const [provider, creds] of byProvider.entries()) {
      const grouped = groupStoredCredentials(provider, creds);
      savedAccountsCache.set(provider, grouped.map(toSummary));
    }
    cliAccountsCache = null;
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'provider-accounts: cache warmup failed',
    );
  }
}

/**
 * Authoritative async listing of all accounts for a provider (auto-detected
 * CLI profiles, Kory-managed CLI profiles, OAuth accounts, and saved API-key
 * accounts). Also updates the synchronous status cache.
 */
export async function listProviderAccounts(
  provider: string,
  providerConfig?: ProviderConfig,
): Promise<StoredProviderAccount[]> {
  const credentials = await credentialsService.list(LOCAL_USER_ID, {
    provider,
    isActive: true,
  });
  const stored = groupStoredCredentials(provider, credentials);
  savedAccountsCache.set(provider, stored.map(toSummary));

  const storedIds = new Set(stored.map((account) => account.id));
  cliAccountsCache = null;
  const cliAccounts: StoredProviderAccount[] = getCachedCliAccountsForProvider(provider)
    .filter((account) => !storedIds.has(account.id))
    .map((account) => ({
      id: account.id,
      provider: account.provider,
      label: account.label,
      createdAt: 0,
      updatedAt: 0,
      hasApiKey: false,
      hasAuthToken: true,
      hasBaseUrl: false,
      source: account.source,
      email: account.email ?? null,
      plan: account.plan ?? null,
      health: account.health ?? 'unknown',
      profileDir: account.profileDir,
      ...(account.launchCommand ? { launchCommand: account.launchCommand } : {}),
    }));

  const combined = [...cliAccounts, ...stored];
  // Keep a missing pin unselected, just like the synchronous status cache.
  const activeId = providerConfig?.activeAccountId ?? combined[0]?.id;

  return combined.map((account) => ({
    ...account,
    active: account.id === activeId,
  }));
}

/**
 * Ensure an already-connected non-CLI provider's existing credential is saved
 * as "Account 1" in `user_credentials` before a second account is added, so
 * adding Account 2 never loses the original account.
 */
export async function ensurePrimaryAccountSaved(
  provider: string,
  config: ProviderConfig | undefined,
  source: 'saved' | 'oauth' = 'saved',
): Promise<string | null> {
  if (!config) return null;
  if (
    CLI_HARNESS_PROVIDERS.has(provider as never) ||
    MANAGED_CLI_PROVIDERS.has(provider as never)
  ) {
    return null;
  }
  const existingCreds = await credentialsService.list(LOCAL_USER_ID, {
    provider,
    isActive: true,
  });
  if (existingCreds.length > 0) {
    const grouped = groupStoredCredentials(provider, existingCreds);
    return grouped[0]?.id ?? null;
  }
  const values = {
    apiKey: config.apiKey?.trim() || undefined,
    authToken: config.authToken?.trim() || undefined,
    baseUrl: config.baseUrl?.trim() || undefined,
  };
  if (!values.apiKey && !values.authToken && !values.baseUrl) return null;

  const accountId = crypto.randomUUID();
  const label = 'Account 1';
  for (const [type, value] of Object.entries(values) as Array<
    ['apiKey' | 'authToken' | 'baseUrl', string | undefined]
  >) {
    if (!value) continue;
    await credentialsService.createCredential({
      userId: LOCAL_USER_ID,
      provider,
      value,
      type,
      metadata: { accountId, label, source },
    });
  }
  await listProviderAccounts(provider, config);
  return accountId;
}

/** Save a new encrypted account bundle into `user_credentials` and update cache. */
export async function saveProviderAccountCredentials(input: {
  provider: string;
  label?: string;
  apiKey?: string;
  authToken?: string;
  baseUrl?: string;
  source?: 'saved' | 'oauth';
  currentConfig?: ProviderConfig;
}): Promise<{ accountId: string; account: StoredProviderAccount | undefined }> {
  if (input.provider === 'github-models') throw new Error(unavailableProviderReason('github-models'));
  const values = {
    apiKey: input.apiKey?.trim() || undefined,
    authToken: input.authToken?.trim() || undefined,
    baseUrl: input.baseUrl?.trim() || undefined,
  };
  if (!values.apiKey && !values.authToken && !values.baseUrl) {
    throw new Error('Provide at least one account credential');
  }

  // Preserve the existing primary credential as Account 1 if it was never saved in user_credentials.
  await ensurePrimaryAccountSaved(input.provider, input.currentConfig, input.source ?? 'saved');

  const existing = await listProviderAccounts(input.provider, input.currentConfig);
  const accountId = crypto.randomUUID();
  const label = input.label?.trim() || `Account ${existing.length + 1}`;
  const createdIds: string[] = [];

  try {
    for (const [type, value] of Object.entries(values) as Array<
      ['apiKey' | 'authToken' | 'baseUrl', string | undefined]
    >) {
      if (!value) continue;
      const created = await credentialsService.createCredential({
        userId: LOCAL_USER_ID,
        provider: input.provider,
        value,
        type,
        metadata: { accountId, label, source: input.source ?? 'saved' },
      });
      createdIds.push(created.id);
    }

    const updated = await listProviderAccounts(input.provider, input.currentConfig);
    return {
      accountId,
      account: updated.find((entry) => entry.id === accountId),
    };
  } catch (err: unknown) {
    for (const id of createdIds) {
      await credentialsService.delete(LOCAL_USER_ID, id);
    }
    throw err;
  }
}

/** Decrypt and return the stored credential bundle for a saved or OAuth account. */
export async function getStoredAccountBundle(
  provider: string,
  accountId: string,
): Promise<{
  account: StoredProviderAccount;
  values: { apiKey?: string; authToken?: string; baseUrl?: string };
} | null> {
  const credentials = await credentialsService.list(LOCAL_USER_ID, {
    provider,
    isActive: true,
  });
  const matching = credentials.filter((credential) => {
    const metadata = readStoredAccountMetadata(credential);
    return (metadata.accountId ?? credential.id) === accountId;
  });

  if (matching.length === 0) return null;

  const values: { apiKey?: string; authToken?: string; baseUrl?: string } = {};
  for (const credential of matching) {
    const plaintext = await credentialsService.get(
      LOCAL_USER_ID,
      credential.id,
      'activate_provider_account',
    );
    if (!plaintext) continue;
    values[credential.type] = plaintext;
  }

  const [account] = groupStoredCredentials(provider, matching);
  return account ? { account, values } : null;
}

/** True when a provider supports Kory-managed CLI isolated account creation. */
export function supportsManagedCliAccounts(provider: string): boolean {
  return Boolean(getCliAccountSpec(provider));
}
