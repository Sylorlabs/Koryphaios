import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { serverLog } from '../logger';
import {
  getCliAccountLabelOverride,
  getCliAccountSpec,
  hasManagedCliAccountCredentials,
  listManagedCliAccounts,
  resolveCliAccountConfigDir,
} from './managed-cli-accounts';

export type CliAccountHealth = 'ready' | 'expired' | 'unknown';

export interface DiscoveredCliAccount {
  id: string;
  provider: string;
  label: string;
  email: string | null;
  plan: string | null;
  profileDir: string;
  authFile: string;
  command: string;
  commandArgs: string[];
  /** Optional launch command configured by the user (e.g. `agy1`). */
  launchCommand?: string;
  /** Optional resolved executable path for a wrapper command. */
  commandOverride?: string;
  /** Allowlisted profile-scoping environment variables from a launch command. */
  envOverrides?: Record<string, string>;
  health: CliAccountHealth;
  expiresAt: number | null;
  source: 'cli-autodetect' | 'cli-managed';
}

type ProfileDefinition = {
  provider: string;
  command: string;
  directoryPrefix: string;
  authFiles: string[];
  /** Optional sibling home prefixes in $HOME (e.g. `.agy1/.gemini/...`). */
  siblingHomePrefixes?: string[];
  siblingAuthFiles?: string[];
};

const jsonHealthCache = new Map<string, { fingerprint: string; valid: boolean }>();
const MAX_JSON_HEALTH_CACHE_ENTRIES = 256;

/** A stable, human-facing name for a local CLI profile. This deliberately
 * describes the command context, not an email address or extracted token. */
export function cliAccountCommandLabel(
  definition: Pick<ProfileDefinition, 'provider' | 'directoryPrefix'>,
  profileDir: string,
): string {
  const profileName = basename(profileDir);
  if (profileName === definition.directoryPrefix) return definition.provider;
  const suffix = profileName.slice(definition.directoryPrefix.length).replace(/^[-_\s]+/, '');
  if (!suffix) return definition.provider;
  // `.codex2` is conventionally invoked through CODEX_HOME=~/.codex2. Present
  // that context as the command users recognize: “codex 2”.
  return `${definition.provider} ${suffix
    .replace(/([a-zA-Z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([a-zA-Z])/g, '$1 $2')
    .replace(/[-_]+/g, ' ')}`
    .replace(/\s+/g, ' ')
    .trim();
}

// These are login stores owned by the official CLI harnesses. Numbered or
// suffixed sibling homes are intentionally included: users commonly isolate
// work/personal subscriptions with wrappers such as CODEX_HOME=~/.codex2.
//
// Freebuff is deliberately not listed here because its profile
// layout does not follow this generic $HOME-prefix scheme. Freebuff accounts
// are discovered by discoverFreebuffAccounts() under ~/.config/manicode* and
// its PTY usage is surfaced from Kory-owned provider events.
const PROFILE_DEFINITIONS: ProfileDefinition[] = [
  { provider: 'codex', command: 'codex', directoryPrefix: '.codex', authFiles: ['auth.json'] },
  {
    provider: 'claude',
    command: 'claude',
    directoryPrefix: '.claude',
    authFiles: ['.credentials.json'],
  },
  { provider: 'grok', command: 'grok', directoryPrefix: '.grok', authFiles: ['auth.json'] },
  {
    provider: 'codebuddy',
    command: 'codebuddy',
    directoryPrefix: '.codebuddy',
    authFiles: ['settings.json', 'auth.json', 'user-state.json'],
  },
  {
    provider: 'cursor',
    command: 'cursor-agent',
    directoryPrefix: '.cursor',
    authFiles: ['cli-config.json'],
  },
  {
    provider: 'qoder',
    command: 'qodercli',
    directoryPrefix: '.qoder',
    authFiles: ['auth.json', 'credentials.json'],
  },
  {
    provider: 'hermes',
    command: 'hermes',
    directoryPrefix: '.hermes',
    authFiles: ['config.yaml'],
  },
  {
    provider: 'antigravity',
    command: 'agy',
    directoryPrefix: '.gemini',
    authFiles: ['antigravity-cli/antigravity-oauth-token', 'antigravity-cli/auth.json'],
    siblingHomePrefixes: ['.agy', '.antigravity'],
    siblingAuthFiles: [
      '.gemini/antigravity-cli/antigravity-oauth-token',
      '.gemini/antigravity-cli/auth.json',
    ],
  },
  {
    provider: 'devin',
    command: 'devin',
    directoryPrefix: '.local/share/devin',
    authFiles: ['credentials.toml'],
  },
  {
    provider: 'opencode',
    command: 'opencode',
    directoryPrefix: '.local/share/opencode',
    authFiles: ['auth.json'],
  },
  // Kimi Code stores its OAuth device-flow credentials under ~/.kimi (the
  // official kimi CLI's home). Sibling homes like ~/.kimi2 are discovered
  // too, so users with multiple Kimi accounts can pick + order them.
  {
    provider: 'kimicode',
    command: 'kimi',
    directoryPrefix: '.kimi',
    authFiles: ['credentials/kimi-code.json'],
  },
];

function hasValidJson(path: string): boolean {
  // Non-JSON credential formats (e.g. Devin's credentials.toml) are valid by
  // existence — only JSON files can be malformed, so never warn about them.
  if (!path.endsWith('.json')) return true;
  let size = 0;
  let modifiedAt = 0;
  try {
    const stat = statSync(path);
    size = stat.size;
    modifiedAt = stat.mtimeMs;
  } catch (err: unknown) {
    serverLog.debug(
      { errorType: err instanceof Error ? err.name : 'UnknownError' },
      'cli-accounts: account file metadata unavailable',
    );
    return false;
  }

  const fingerprint = `${modifiedAt}:${size}`;
  const cached = jsonHealthCache.get(path);
  if (cached?.fingerprint === fingerprint) return cached.valid;

  let valid = false;
  try {
    JSON.parse(readFileSync(path, 'utf8'));
    valid = true;
  } catch (err: unknown) {
    serverLog.debug(
      {
        fileName: basename(path),
        bytes: size,
        errorType: err instanceof Error ? err.name : 'UnknownError',
      },
      'cli-accounts: account JSON is malformed',
    );
  }

  jsonHealthCache.set(path, { fingerprint, valid });
  if (jsonHealthCache.size > MAX_JSON_HEALTH_CACHE_ENTRIES) {
    jsonHealthCache.delete(jsonHealthCache.keys().next().value as string);
  }
  return valid;
}

export function resetCliAccountJsonCacheForTests(): void {
  jsonHealthCache.clear();
}

function identityFromAuth(
  path: string,
): Pick<DiscoveredCliAccount, 'email' | 'plan' | 'expiresAt' | 'health'> {
  if (!hasValidJson(path)) {
    return { email: null, plan: null, expiresAt: null, health: 'unknown' };
  }
  // These files are merely local CLI state. JWT payloads are unsigned input
  // until their signatures and issuer are verified, while email, plan, and
  // expiry fields in local JSON can be stale or user-edited. Do not present
  // any of them as authenticated account metadata. A provider/CLI probe owns
  // the eventual verification verdict.
  return {
    email: null,
    plan: null,
    expiresAt: null,
    health: 'unknown',
  };
}

function candidateDirectories(home: string, definition: ProfileDefinition): Array<{ dir: string; sibling: boolean }> {
  if (definition.directoryPrefix.includes('/')) {
    const exact = join(home, definition.directoryPrefix);
    return existsSync(exact) ? [{ dir: exact, sibling: false }] : [];
  }
  try {
    const entries = readdirSync(home);
    const results: Array<{ dir: string; sibling: boolean }> = [];
    for (const name of entries) {
      const isPrimary =
        name === definition.directoryPrefix || name.startsWith(definition.directoryPrefix);
      const isSibling =
        !isPrimary &&
        Boolean(definition.siblingHomePrefixes?.some((prefix) => name.startsWith(prefix)));
      if (!isPrimary && !isSibling) continue;
      const fullPath = join(home, name);
      try {
        if (statSync(fullPath).isDirectory()) {
          results.push({ dir: fullPath, sibling: isSibling });
        }
      } catch (err: unknown) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'cli-accounts: statSync failed during directory filter',
        );
      }
    }
    return results;
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'cli-accounts: candidate directory scan failed',
    );
    return [];
  }
}

export function discoverCliAccounts(home = homedir()): DiscoveredCliAccount[] {
  const accounts: DiscoveredCliAccount[] = [];
  for (const definition of PROFILE_DEFINITIONS) {
    for (const candidate of candidateDirectories(home, definition)) {
      const profileDir = candidate.dir;
      const filesToCheck = candidate.sibling
        ? (definition.siblingAuthFiles ?? definition.authFiles)
        : definition.authFiles;
      const authFile = filesToCheck.map((file) => join(profileDir, file)).find(existsSync);
      if (!authFile) continue;
      const identity = identityFromAuth(authFile);
      const commandLabel = candidate.sibling
        ? basename(profileDir).replace(/^\.+/, '')
        : cliAccountCommandLabel(definition, profileDir);
      accounts.push({
        id: `cli:${definition.provider}:${Buffer.from(profileDir).toString('base64url')}`,
        provider: definition.provider,
        // Keep the command profile first: it is what distinguishes accounts in
        // model pickers, billing, and an actual spawned CLI process.
        label: commandLabel,
        ...identity,
        profileDir,
        authFile,
        command: definition.command,
        commandArgs: [],
        source: 'cli-autodetect',
      });
    }
  }
  return accounts.sort(
    (a, b) => a.provider.localeCompare(b.provider) || a.label.localeCompare(b.label),
  );
}

export function getDiscoveredCliAccount(id: string): DiscoveredCliAccount | null {
  return discoverCliAccounts().find((account) => account.id === id) ?? null;
}

/**
 * List both auto-detected local CLI accounts and Kory-managed isolated CLI
 * accounts for a provider (or all providers), applying any custom label
 * overrides saved by the user.
 */
export function listAllCliAccounts(
  provider?: string,
  home = homedir(),
): Array<DiscoveredCliAccount & { configDir: string }> {
  const byDir = new Map<string, DiscoveredCliAccount & { configDir: string }>();
  const combined: Array<DiscoveredCliAccount & { configDir: string }> = [];

  for (const acct of discoverCliAccounts(home)) {
    if (provider && acct.provider !== provider) continue;
    const override = getCliAccountLabelOverride(acct.id);
    const entry: DiscoveredCliAccount & { configDir: string } = {
      ...acct,
      label: override ?? acct.label,
      configDir: resolveCliAccountConfigDir(acct.provider, acct.profileDir),
    };
    byDir.set(acct.profileDir, entry);
    combined.push(entry);
  }

  for (const managed of listManagedCliAccounts(provider)) {
    const existing = managed.profileDir ? byDir.get(managed.profileDir) : undefined;
    if (existing) {
      // Preserve the user's attached launchCommand / label metadata on an already-detected folder.
      if (managed.launchCommand && !existing.launchCommand) {
        existing.launchCommand = managed.launchCommand;
      }
      if (managed.commandOverride && !existing.commandOverride) {
        existing.commandOverride = managed.commandOverride;
      }
      if (managed.envOverrides && !existing.envOverrides) {
        existing.envOverrides = managed.envOverrides;
      }
      if (managed.label && !getCliAccountLabelOverride(existing.id)) {
        existing.label = managed.label;
      }
      continue;
    }
    const spec = getCliAccountSpec(managed.provider);
    const hasCreds = managed.profileDir
      ? hasManagedCliAccountCredentials(managed.provider, managed.profileDir)
      : Boolean(managed.commandOverride);
    const matchedAuthRel = managed.profileDir
      ? spec?.authRelPaths.find((rel) => existsSync(join(managed.profileDir, rel)))
      : undefined;
    const entry: DiscoveredCliAccount & { configDir: string } = {
      id: managed.id,
      provider: managed.provider,
      label: managed.label,
      email: null,
      plan: null,
      profileDir: managed.profileDir,
      configDir: managed.profileDir
        ? resolveCliAccountConfigDir(managed.provider, managed.profileDir)
        : '',
      authFile: matchedAuthRel ? join(managed.profileDir, matchedAuthRel) : '',
      command: managed.commandOverride ?? spec?.command ?? managed.provider,
      commandArgs: managed.commandArgs ?? [],
      ...(managed.launchCommand ? { launchCommand: managed.launchCommand } : {}),
      ...(managed.commandOverride ? { commandOverride: managed.commandOverride } : {}),
      ...(managed.envOverrides ? { envOverrides: managed.envOverrides } : {}),
      health: hasCreds ? 'ready' : 'unknown',
      expiresAt: null,
      source: 'cli-managed',
    };
    if (managed.profileDir) byDir.set(managed.profileDir, entry);
    combined.push(entry);
  }

  return combined;
}

/** Resolve any CLI account (auto-detected or Kory-managed) by provider + accountId. */
export function resolveCliAccountById(
  provider: string,
  accountId: string | undefined,
  home = homedir(),
): (DiscoveredCliAccount & { configDir: string }) | null {
  if (!accountId || provider === 'codex-auth') return null;
  return (
    listAllCliAccounts(provider, home).find((account) => account.id === accountId) ?? null
  );
}
