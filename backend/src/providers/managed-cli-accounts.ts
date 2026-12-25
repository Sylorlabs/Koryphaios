/**
 * Managed isolated CLI accounts and custom account labels.
 *
 * Allows Koryphaios to create, sign into, rename, and delete isolated CLI
 * account profiles (for Antigravity, Claude Code, Codex, Devin, Freebuff,
 * OpenCode, Cursor, Grok, Kimi Code, Qoder, Hermes, CodeBuddy, etc.) under a
 * Koryphaios-owned directory without touching the user's primary login or OS
 * keychain.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { serverLog } from '../logger';
import { discardTree } from '../runtime/discard-tree';
import { laneRun, laneWrap } from '../runtime/lanes';
import { isMac, isUnix, isWindows } from '../runtime/platform';
import { getSafeSubprocessEnv } from '../runtime/safe-env';
import { whichBinary } from './cli-detection';
import { resolveCliLaunchInput } from './cli-launch-command';
import { ensureManagedCliDirectory, writeManagedCliFile } from './managed-cli-storage';
import { terminateChildProcess } from './terminate-child';

export interface ManagedCliAccountRecord {
  id: string;
  provider: string;
  label: string;
  /** Root home directory for a Kory-managed profile, or user-supplied profile dir (empty if executable-only wrapper). */
  profileDir: string;
  /** True when Koryphaios owns and created `profileDir` (safe to delete with discardTree). */
  managed: boolean;
  /** Optional launch command typed by the user (e.g. `agy1` or `HOME=~/.agy1 agy`). */
  launchCommand?: string;
  /** Resolved executable path when launched via a wrapper command/binary. */
  commandOverride?: string;
  /** Static arguments extracted from `launchCommand` (never shell-evaluated). */
  commandArgs?: string[];
  /** Allowlisted profile-scoping environment variables extracted from `launchCommand`. */
  envOverrides?: Record<string, string>;
  createdAt: number;
  updatedAt: number;
}

interface ManagedCliAccountsRegistryFile {
  version: 1;
  accounts: ManagedCliAccountRecord[];
  /** Custom display label overrides for auto-detected CLI accounts (keyed by account id). */
  labelOverrides: Record<string, string>;
}

export interface CliAccountSpec {
  provider: string;
  command: string;
  loginArgs: string[];
  /** Relative paths under the account home root whose presence proves a saved login. */
  authRelPaths: string[];
  /** Optional relative dot/config dir inside the account home root (e.g. `.gemini`). */
  profileSubdir: string;
  /** Build environment overrides to isolate this CLI into `homeRoot`. */
  envForHome: (homeRoot: string) => Record<string, string>;
  /**
   * When true on macOS, wrap the interactive login process with Seatbelt
   * denying `/usr/bin/security` so go-keyring / keychain-backed CLIs write
   * portable file credentials into `homeRoot` instead of overwriting the
   * user's shared macOS login keychain.
   */
  denyMacKeychain?: boolean;
  /** Human-readable manual command hint if the CLI cannot finish headlessly. */
  manualCommandHint: (homeRoot: string) => string;
}

const MACOS_KEYCHAIN_DENY_SEATBELT =
  '(version 1)(allow default)(deny process-exec (literal "/usr/bin/security"))';

const CLI_LOGIN_TIMEOUT_MS = 5 * 60_000;
const MAX_CAPTURED_OUTPUT_BYTES = 16 * 1024;
const URL_REGEX = /https:\/\/[^\s"'<>)\]]+/gi;

export const CLI_ACCOUNT_SPECS: Record<string, CliAccountSpec> = {
  antigravity: {
    provider: 'antigravity',
    command: 'agy',
    loginArgs: ['login'],
    authRelPaths: [
      join('.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      join('.gemini', 'antigravity-cli', 'auth.json'),
      join('antigravity-cli', 'antigravity-oauth-token'),
      join('antigravity-cli', 'auth.json'),
    ],
    profileSubdir: '.gemini',
    envForHome: (homeRoot) => ({
      HOME: homeRoot,
      USERPROFILE: homeRoot,
      ANTIGRAVITY_HOME: homeRoot,
      GEMINI_DIR: join(homeRoot, '.gemini'),
    }),
    denyMacKeychain: true,
    manualCommandHint: (homeRoot) =>
      isMac()
        ? `sandbox-exec -p '${MACOS_KEYCHAIN_DENY_SEATBELT}' env HOME=${JSON.stringify(homeRoot)} agy login`
        : `HOME=${JSON.stringify(homeRoot)} agy login`,
  },
  claude: {
    provider: 'claude',
    command: 'claude',
    loginArgs: ['auth', 'login'],
    authRelPaths: [join('.claude', '.credentials.json'), '.credentials.json'],
    profileSubdir: '.claude',
    envForHome: (homeRoot) => ({
      HOME: homeRoot,
      USERPROFILE: homeRoot,
      CLAUDE_CONFIG_DIR: join(homeRoot, '.claude'),
    }),
    denyMacKeychain: true,
    manualCommandHint: (homeRoot) =>
      `CLAUDE_CONFIG_DIR=${JSON.stringify(join(homeRoot, '.claude'))} claude auth login`,
  },
  codex: {
    provider: 'codex',
    command: 'codex',
    loginArgs: ['login'],
    authRelPaths: [join('.codex', 'auth.json'), 'auth.json'],
    profileSubdir: '.codex',
    envForHome: (homeRoot) => ({
      HOME: homeRoot,
      USERPROFILE: homeRoot,
      CODEX_HOME: join(homeRoot, '.codex'),
    }),
    manualCommandHint: (homeRoot) =>
      `CODEX_HOME=${JSON.stringify(join(homeRoot, '.codex'))} codex login`,
  },
  'codex-auth': {
    provider: 'codex-auth',
    command: 'codex',
    loginArgs: [],
    authRelPaths: ['auth.json', join('.codex', 'auth.json')],
    profileSubdir: '',
    envForHome: (homeRoot) => ({
      CODEX_HOME: homeRoot,
    }),
    manualCommandHint: (homeRoot) => `CODEX_HOME=${JSON.stringify(homeRoot)} codex login`,
  },
  devin: {
    provider: 'devin',
    command: 'devin',
    loginArgs: ['auth', 'login'],
    authRelPaths: [join('.local', 'share', 'devin', 'credentials.toml'), 'credentials.toml'],
    profileSubdir: join('.local', 'share', 'devin'),
    envForHome: (homeRoot) => ({
      HOME: homeRoot,
      USERPROFILE: homeRoot,
      XDG_DATA_HOME: join(homeRoot, '.local', 'share'),
      XDG_CONFIG_HOME: join(homeRoot, '.config'),
    }),
    manualCommandHint: (homeRoot) =>
      `HOME=${JSON.stringify(homeRoot)} XDG_DATA_HOME=${JSON.stringify(join(homeRoot, '.local', 'share'))} devin auth login`,
  },
  freebuff: {
    provider: 'freebuff',
    command: 'freebuff',
    loginArgs: ['login'],
    authRelPaths: [join('.config', 'manicode', 'credentials.json'), 'credentials.json'],
    profileSubdir: join('.config', 'manicode'),
    envForHome: (homeRoot) => ({
      HOME: homeRoot,
      USERPROFILE: homeRoot,
      XDG_CONFIG_HOME: join(homeRoot, '.config'),
    }),
    manualCommandHint: (homeRoot) =>
      `HOME=${JSON.stringify(homeRoot)} XDG_CONFIG_HOME=${JSON.stringify(join(homeRoot, '.config'))} freebuff login`,
  },
  opencode: {
    provider: 'opencode',
    command: 'opencode',
    loginArgs: ['auth', 'login'],
    authRelPaths: [join('.local', 'share', 'opencode', 'auth.json'), 'auth.json'],
    profileSubdir: join('.local', 'share', 'opencode'),
    envForHome: (homeRoot) => ({
      HOME: homeRoot,
      USERPROFILE: homeRoot,
      XDG_DATA_HOME: join(homeRoot, '.local', 'share'),
      XDG_CONFIG_HOME: join(homeRoot, '.config'),
      XDG_STATE_HOME: join(homeRoot, '.local', 'state'),
      XDG_CACHE_HOME: join(homeRoot, '.cache'),
    }),
    manualCommandHint: (homeRoot) => `HOME=${JSON.stringify(homeRoot)} opencode auth login`,
  },
  cursor: {
    provider: 'cursor',
    command: 'cursor-agent',
    loginArgs: ['login'],
    authRelPaths: [join('.cursor', 'cli-config.json'), 'cli-config.json'],
    profileSubdir: '.cursor',
    envForHome: (homeRoot) => ({ HOME: homeRoot, USERPROFILE: homeRoot }),
    manualCommandHint: (homeRoot) => `HOME=${JSON.stringify(homeRoot)} cursor-agent login`,
  },
  grok: {
    provider: 'grok',
    command: 'grok',
    loginArgs: ['login'],
    authRelPaths: [join('.grok', 'auth.json'), 'auth.json'],
    profileSubdir: '.grok',
    envForHome: (homeRoot) => ({
      HOME: homeRoot,
      USERPROFILE: homeRoot,
      GROK_HOME: join(homeRoot, '.grok'),
    }),
    manualCommandHint: (homeRoot) => `HOME=${JSON.stringify(homeRoot)} grok login`,
  },
  qoder: {
    provider: 'qoder',
    command: 'qodercli',
    loginArgs: ['login'],
    authRelPaths: [
      join('.qoder', 'auth.json'),
      join('.qoder', 'credentials.json'),
      'auth.json',
      'credentials.json',
    ],
    profileSubdir: '.qoder',
    envForHome: (homeRoot) => ({ HOME: homeRoot, USERPROFILE: homeRoot }),
    manualCommandHint: (homeRoot) => `HOME=${JSON.stringify(homeRoot)} qodercli login`,
  },
  hermes: {
    provider: 'hermes',
    command: 'hermes',
    loginArgs: ['login'],
    authRelPaths: [join('.hermes', 'config.yaml'), 'config.yaml'],
    profileSubdir: '.hermes',
    envForHome: (homeRoot) => ({
      HOME: homeRoot,
      USERPROFILE: homeRoot,
      HERMES_HOME: join(homeRoot, '.hermes'),
    }),
    manualCommandHint: (homeRoot) =>
      `HERMES_HOME=${JSON.stringify(join(homeRoot, '.hermes'))} hermes login`,
  },
  codebuddy: {
    provider: 'codebuddy',
    command: 'codebuddy',
    loginArgs: ['login'],
    authRelPaths: [
      join('.codebuddy', 'auth.json'),
      join('.codebuddy', 'settings.json'),
      join('.codebuddy', 'user-state.json'),
      'auth.json',
    ],
    profileSubdir: '.codebuddy',
    envForHome: (homeRoot) => ({ HOME: homeRoot, USERPROFILE: homeRoot }),
    manualCommandHint: (homeRoot) => `HOME=${JSON.stringify(homeRoot)} codebuddy login`,
  },
  kimicode: {
    provider: 'kimicode',
    command: 'kimi',
    loginArgs: ['login'],
    authRelPaths: [
      join('.kimi', 'credentials', 'kimi-code.json'),
      join('credentials', 'kimi-code.json'),
    ],
    profileSubdir: '.kimi',
    envForHome: (homeRoot) => ({
      HOME: homeRoot,
      USERPROFILE: homeRoot,
      KIMI_HOME: join(homeRoot, '.kimi'),
    }),
    manualCommandHint: (homeRoot) => `HOME=${JSON.stringify(homeRoot)} kimi login`,
  },
};

export function getCliAccountSpec(provider: string): CliAccountSpec | undefined {
  return CLI_ACCOUNT_SPECS[provider];
}

export function getManagedCliAccountsRoot(): string {
  const override = process.env.KORYPHAIOS_CLI_ACCOUNTS_DIR?.trim();
  if (override) return resolve(override);
  return join(homedir(), '.koryphaios', 'cli-accounts');
}

function registryFilePath(): string {
  return join(getManagedCliAccountsRoot(), 'registry.json');
}

function readRegistry(): ManagedCliAccountsRegistryFile {
  const filePath = registryFilePath();
  if (!existsSync(filePath)) {
    return { version: 1, accounts: [], labelOverrides: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ManagedCliAccountsRegistryFile>;
    const accounts = Array.isArray(raw.accounts)
      ? raw.accounts.filter(
          (entry): entry is ManagedCliAccountRecord =>
            Boolean(entry) &&
            typeof entry.id === 'string' &&
            typeof entry.provider === 'string' &&
            typeof entry.label === 'string' &&
            typeof entry.profileDir === 'string',
        )
      : [];
    const labelOverrides =
      raw.labelOverrides && typeof raw.labelOverrides === 'object' && !Array.isArray(raw.labelOverrides)
        ? Object.fromEntries(
            Object.entries(raw.labelOverrides).filter(
              (pair): pair is [string, string] => typeof pair[1] === 'string' && pair[1].trim().length > 0,
            ),
          )
        : {};
    return { version: 1, accounts, labelOverrides };
  } catch (err: unknown) {
    serverLog.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'managed-cli-accounts: failed to parse registry.json',
    );
    return { version: 1, accounts: [], labelOverrides: {} };
  }
}

function writeRegistry(data: ManagedCliAccountsRegistryFile): void {
  const root = getManagedCliAccountsRoot();
  ensureManagedCliDirectory(root, { root });
  writeManagedCliFile(registryFilePath(), JSON.stringify(data, null, 2), {}, { root });
}

export function listManagedCliAccounts(provider?: string): ManagedCliAccountRecord[] {
  const { accounts } = readRegistry();
  const filtered = provider ? accounts.filter((a) => a.provider === provider) : accounts;
  return filtered.sort((a, b) => a.createdAt - b.createdAt || a.label.localeCompare(b.label));
}

export function getManagedCliAccount(id: string): ManagedCliAccountRecord | null {
  return readRegistry().accounts.find((a) => a.id === id) ?? null;
}

export function getCliAccountLabelOverride(accountId: string): string | undefined {
  return readRegistry().labelOverrides[accountId];
}

export function setCliAccountLabelOverride(accountId: string, label: string): void {
  const trimmed = label.trim();
  if (!trimmed) return;
  const reg = readRegistry();
  const managed = reg.accounts.find((a) => a.id === accountId);
  if (managed) {
    managed.label = trimmed;
    managed.updatedAt = Date.now();
  } else {
    reg.labelOverrides[accountId] = trimmed;
  }
  writeRegistry(reg);
}

/** Check whether a CLI account profile directory contains any expected auth file. */
export function hasManagedCliAccountCredentials(provider: string, profileDir: string): boolean {
  const spec = CLI_ACCOUNT_SPECS[provider];
  if (!spec) return existsSync(profileDir);
  return spec.authRelPaths.some((rel) => existsSync(join(profileDir, rel)));
}

/** Return the config/dot directory for a CLI account (e.g. `<home>/.gemini` or `<dir>` if already the dot dir). */
export function resolveCliAccountConfigDir(provider: string, profileDir: string): string {
  const spec = CLI_ACCOUNT_SPECS[provider];
  if (!spec || !spec.profileSubdir) return profileDir;
  const nested = join(profileDir, spec.profileSubdir);
  if (existsSync(nested)) return nested;
  // User-attached or auto-detected sibling dir may already point directly at `.gemini2` / `.codex2`.
  if (spec.authRelPaths.some((rel) => existsSync(join(profileDir, rel)))) {
    return profileDir;
  }
  return nested;
}

/**
 * Create a new isolated Kory-managed CLI account directory or attach an
 * existing local CLI profile directory / launch command (e.g. `agy1`,
 * `HOME=~/.agy1 agy`, or `~/.gemini2`).
 */
export function createManagedCliAccount(input: {
  provider: string;
  label?: string;
  profileDir?: string;
  launchCommand?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
}): ManagedCliAccountRecord {
  const reg = readRegistry();
  const existingForProvider = reg.accounts.filter((a) => a.provider === input.provider);
  const id = `cli-managed:${input.provider}:${crypto.randomUUID()}`;
  const now = Date.now();
  const rawAttach = input.launchCommand?.trim() || input.profileDir?.trim() || '';
  const managed = !rawAttach;

  let profileDir = '';
  let launchCommand: string | undefined;
  let commandOverride: string | undefined;
  let commandArgs: string[] | undefined;
  let envOverrides: Record<string, string> | undefined;
  let suggestedLabel: string | undefined;

  if (managed) {
    const accountsRoot = getManagedCliAccountsRoot();
    profileDir = join(accountsRoot, input.provider, id.split(':').pop()!);
    ensureManagedCliDirectory(profileDir, { root: accountsRoot });
    const spec = CLI_ACCOUNT_SPECS[input.provider];
    if (spec?.profileSubdir) {
      ensureManagedCliDirectory(join(profileDir, spec.profileSubdir), { root: accountsRoot });
    }
  } else {
    const resolved = resolveCliLaunchInput(input.provider, rawAttach, {
      home: input.home,
      env: input.env,
    });
    profileDir = resolved.profileDir ?? '';
    launchCommand = resolved.launchCommand;
    commandOverride = resolved.commandOverride;
    commandArgs = resolved.commandArgs;
    envOverrides = resolved.envOverrides;
    suggestedLabel = resolved.suggestedLabel;
  }

  const label =
    input.label?.trim() || suggestedLabel || `Account ${existingForProvider.length + 2}`;
  const record: ManagedCliAccountRecord = {
    id,
    provider: input.provider,
    label,
    profileDir,
    managed,
    ...(launchCommand ? { launchCommand } : {}),
    ...(commandOverride ? { commandOverride } : {}),
    ...(commandArgs && commandArgs.length > 0 ? { commandArgs } : {}),
    ...(envOverrides && Object.keys(envOverrides).length > 0 ? { envOverrides } : {}),
    createdAt: now,
    updatedAt: now,
  };
  reg.accounts.push(record);
  writeRegistry(reg);
  return record;
}

/** Remove a Kory-managed CLI account record (and discard its isolated directory when Kory-owned). */
export function deleteManagedCliAccount(provider: string, accountId: string): boolean {
  const reg = readRegistry();
  const idx = reg.accounts.findIndex((a) => a.provider === provider && a.id === accountId);
  if (idx === -1) return false;
  const [removed] = reg.accounts.splice(idx, 1);
  delete reg.labelOverrides[accountId];
  writeRegistry(reg);
  if (removed?.managed && removed.profileDir && existsSync(removed.profileDir)) {
    discardTree(removed.profileDir);
  }
  return true;
}

// ─── Interactive CLI account sign-in runner ─────────────────────────────────

export interface CliAccountLoginPromptOption {
  value: string;
  label: string;
}

export interface CliAccountLoginPrompt {
  message: string;
  options: CliAccountLoginPromptOption[];
}

export interface CliAccountLoginSession {
  loginId: string;
  provider: string;
  accountId: string;
  label: string;
  profileDir: string;
  status: 'pending' | 'completed' | 'failed' | 'cancelled';
  verificationUrl?: string;
  manualCommand: string;
  message?: string;
  error?: string;
  prompt?: CliAccountLoginPrompt;
  startedAt: number;
}

const ANSI_ESCAPE_REGEX = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;

/** Strip terminal ANSI color and cursor escape sequences from captured CLI output. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_REGEX, '');
}

/**
 * Detect interactive numbered selection prompts emitted by CLIs such as `agy login`
 * (e.g. "Select a plan for ...:\n  1. Antigravity Starter Quota\nEnter plan number (1-1, or q to cancel):").
 */
export function parseCliLoginPrompt(output: string): CliAccountLoginPrompt | null {
  const clean = stripAnsi(output).replace(/\r\n?/g, '\n');
  const lines = clean.split('\n');
  let promptLineIdx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (
      /^(?:enter|choose|select)\b.*(?:\(\s*\d+\s*[-–]\s*\d+[^)]*\)|number|option|plan)\s*[:?]\s*$/i.test(
        trimmed,
      )
    ) {
      promptLineIdx = i;
    }
    break;
  }
  if (promptLineIdx === -1) return null;

  const options: CliAccountLoginPromptOption[] = [];
  let cursor = promptLineIdx - 1;
  while (cursor >= 0) {
    const trimmed = lines[cursor]!.trim();
    if (!trimmed) {
      if (options.length > 0) break;
      cursor -= 1;
      continue;
    }
    const match = trimmed.match(/^(\d+)[.)]\s+(.+)$/);
    if (!match) break;
    options.unshift({ value: match[1]!, label: match[2]!.trim() });
    cursor -= 1;
  }
  if (options.length === 0) return null;

  let heading = '';
  for (let i = cursor; i >= 0; i -= 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    heading = trimmed.replace(/:$/, '');
    break;
  }

  return {
    message: heading || lines[promptLineIdx]!.trim().replace(/:\s*$/, ''),
    options,
  };
}

/** Extract the most informative error line from captured CLI login output. */
export function extractCliLoginError(output: string): string | null {
  const clean = stripAnsi(output).replace(/\r\n?/g, '\n');
  const lines = clean
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    const explicit = line.match(/(?:^|:\s*)(Error:\s*.+|error:\s*.+|fatal:\s*.+)$/);
    if (explicit?.[1]) {
      return explicit[1].trim().slice(0, 240);
    }
  }
  return null;
}

interface ActiveLoginEntry {
  session: CliAccountLoginSession;
  child: ChildProcess | null;
  timeout: ReturnType<typeof setTimeout> | null;
  capturedOutput: string;
  promptCursor: number;
}

const activeCliLogins = new Map<string, ActiveLoginEntry>();

function pruneOldCliLogins(): void {
  const cutoff = Date.now() - 15 * 60_000;
  for (const [id, entry] of activeCliLogins.entries()) {
    if (entry.session.status !== 'pending' && entry.session.startedAt < cutoff) {
      activeCliLogins.delete(id);
    }
  }
}

export function getCliAccountLoginStatus(loginId: string): CliAccountLoginSession | null {
  const entry = activeCliLogins.get(loginId);
  if (!entry) return null;
  // Re-check credential presence on poll in case the user signed in via manual command
  // (including after an earlier failed attempt) or the CLI wrote the file before exit.
  if (
    (entry.session.status === 'pending' || entry.session.status === 'failed') &&
    hasManagedCliAccountCredentials(entry.session.provider, entry.session.profileDir)
  ) {
    entry.session.status = 'completed';
    entry.session.error = undefined;
    entry.session.prompt = undefined;
    entry.session.message = 'Account signed in and ready.';
  }
  return { ...entry.session };
}

/** Write a single-line interactive response (such as a plan selection) to a running CLI login process. */
export function submitCliAccountLoginInput(
  loginId: string,
  input: string,
): CliAccountLoginSession | null {
  const entry = activeCliLogins.get(loginId);
  if (!entry || entry.session.status !== 'pending') return null;
  const sanitized = input.replace(/[\r\n]+/g, '').trim();
  if (!sanitized) return { ...entry.session };
  const stdin = entry.child?.stdin;
  if (!stdin || stdin.destroyed || !stdin.writable) {
    return { ...entry.session };
  }
  try {
    stdin.write(`${sanitized}\n`);
    entry.promptCursor = entry.capturedOutput.length;
    entry.session.prompt = undefined;
    entry.session.message = 'Finishing sign-in…';
  } catch (err: unknown) {
    entry.session.error = err instanceof Error ? err.message : String(err);
  }
  return { ...entry.session };
}

export async function cancelCliAccountLogin(loginId: string): Promise<boolean> {
  const entry = activeCliLogins.get(loginId);
  if (!entry) return false;
  if (entry.timeout) {
    clearTimeout(entry.timeout);
    entry.timeout = null;
  }
  entry.session.status = 'cancelled';
  entry.session.prompt = undefined;
  if (entry.child) {
    const child = entry.child;
    entry.child = null;
    try {
      child.stdin?.end();
    } catch {
      /* best effort */
    }
    await terminateChildProcess(child);
  }
  return true;
}

/**
 * Start a native CLI login inside a fresh Kory-managed isolated profile dir.
 * On macOS, CLIs that probe the login keychain (`antigravity`, `claude`) are
 * run under a minimal Seatbelt policy denying `/usr/bin/security` so they save
 * portable credentials inside the isolated account directory instead of
 * overwriting the user's primary macOS keychain item.
 */
export function startManagedCliAccountLogin(input: {
  provider: string;
  label?: string;
  accountId?: string;
  existingAccountCount?: number;
  /** Optional command override for tests. */
  binaryOverride?: string;
  /** Optional argument override for tests. */
  argsOverride?: string[];
}): CliAccountLoginSession {
  pruneOldCliLogins();
  const spec = CLI_ACCOUNT_SPECS[input.provider];
  if (!spec) {
    throw new Error(`Provider ${input.provider} does not support CLI account sign-in.`);
  }

  let record = input.accountId ? getManagedCliAccount(input.accountId) : null;
  if (!record) {
    const defaultNum = Math.max(1, (input.existingAccountCount ?? 0) + 1);
    record = createManagedCliAccount({
      provider: input.provider,
      label: input.label?.trim() || `Account ${defaultNum}`,
    });
  }

  const loginId = crypto.randomUUID();
  const manualCommand = spec.manualCommandHint(record.profileDir);
  const session: CliAccountLoginSession = {
    loginId,
    provider: input.provider,
    accountId: record.id,
    label: record.label,
    profileDir: record.profileDir,
    status: 'pending',
    manualCommand,
    message: `Starting ${spec.command} login in an isolated account profile…`,
    startedAt: Date.now(),
  };

  const entry: ActiveLoginEntry = {
    session,
    child: null,
    timeout: null,
    capturedOutput: '',
    promptCursor: 0,
  };
  activeCliLogins.set(loginId, entry);

  const binary = input.binaryOverride ?? whichBinary(spec.command);
  if (!binary) {
    session.message = `${spec.command} CLI was not found on PATH. Run the manual command after installing it, then click Check login.`;
    return { ...session };
  }

  const loginArgs = input.argsOverride ?? spec.loginArgs;
  if (loginArgs.length === 0) {
    session.message = 'Complete sign-in using the browser flow, then refresh accounts.';
    return { ...session };
  }

  const isolatedEnv: NodeJS.ProcessEnv = {
    ...getSafeSubprocessEnv(),
    ...spec.envForHome(record.profileDir),
  };

  const useMacKeychainDeny =
    !input.binaryOverride &&
    spec.denyMacKeychain === true &&
    isMac() &&
    existsSync('/usr/bin/sandbox-exec');
  const spawnCmd = useMacKeychainDeny ? '/usr/bin/sandbox-exec' : binary;
  const spawnArgs = useMacKeychainDeny
    ? ['-p', MACOS_KEYCHAIN_DENY_SEATBELT, binary, ...loginArgs]
    : loginArgs;

  try {
    const child = spawn(spawnCmd, spawnArgs, {
      env: isolatedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: isUnix(),
      shell: isWindows(),
    });
    entry.child = child;
    session.message =
      'Complete sign-in in the browser window that opens (or run the terminal command if needed).';

    let capturedBytes = 0;
    const autoAnsweredPrompts = new Set<string>();
    const handleChunk = laneWrap('cli-account-login-output', (chunk: Buffer) => {
      if (capturedBytes >= MAX_CAPTURED_OUTPUT_BYTES) return;
      const text = chunk.toString('utf8');
      capturedBytes += chunk.byteLength;
      entry.capturedOutput += text;
      const cleanOutput = stripAnsi(entry.capturedOutput);
      const urlMatch = cleanOutput.match(URL_REGEX);
      if (urlMatch?.[0] && (!session.verificationUrl || urlMatch[0].length > session.verificationUrl.length)) {
        session.verificationUrl = urlMatch[0];
      }
      if (session.status !== 'pending') return;
      const prompt = parseCliLoginPrompt(entry.capturedOutput.slice(entry.promptCursor));
      if (!prompt) return;
      if (prompt.options.length === 1) {
        const key = `${prompt.message}\0${prompt.options[0]!.value}`;
        if (!autoAnsweredPrompts.has(key) && child.stdin && !child.stdin.destroyed && child.stdin.writable) {
          autoAnsweredPrompts.add(key);
          entry.promptCursor = entry.capturedOutput.length;
          session.prompt = undefined;
          session.message = `Selecting ${prompt.options[0]!.label}…`;
          try {
            child.stdin.write(`${prompt.options[0]!.value}\n`);
          } catch {
            /* exit handler will surface any failure */
          }
        }
      } else {
        session.prompt = prompt;
        session.message = prompt.message;
      }
    });

    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);

    child.on(
      'error',
      laneWrap('cli-account-login-error', (err: Error) => {
        if (session.status !== 'pending') return;
        session.status = 'failed';
        session.prompt = undefined;
        session.error = err.message;
        entry.child = null;
        if (entry.timeout) {
          clearTimeout(entry.timeout);
          entry.timeout = null;
        }
      }),
    );

    child.on(
      'exit',
      laneWrap('cli-account-login-exit', (code: number | null) => {
        entry.child = null;
        session.prompt = undefined;
        if (entry.timeout) {
          clearTimeout(entry.timeout);
          entry.timeout = null;
        }
        if (session.status !== 'pending') return;
        if (hasManagedCliAccountCredentials(record.provider, record.profileDir) || code === 0) {
          session.status = 'completed';
          session.error = undefined;
          session.message = 'Account signed in and ready.';
        } else {
          session.status = 'failed';
          const detail = extractCliLoginError(entry.capturedOutput);
          session.error = detail
            ? `${spec.command} login failed: ${detail}`
            : `${spec.command} login exited with code ${code ?? 'unknown'}. You can also run the terminal command and click Check login.`;
        }
      }),
    );

    entry.timeout = setTimeout(
      laneWrap('cli-account-login-timeout', () => {
        if (session.status !== 'pending') return;
        session.status = 'failed';
        session.prompt = undefined;
        session.error = 'Sign-in timed out after 5 minutes. Try again or use the terminal command.';
        const running = entry.child;
        entry.child = null;
        if (running) {
          laneRun('cli-account-login-terminate', () => terminateChildProcess(running));
        }
      }),
      CLI_LOGIN_TIMEOUT_MS,
    );
    entry.timeout.unref?.();
  } catch (err: unknown) {
    session.status = 'failed';
    session.prompt = undefined;
    session.error = err instanceof Error ? err.message : String(err);
  }

  return { ...session };
}

/**
 * Helper used in tests to ensure clean directory setup without leaking real HOME.
 */
export function writeManagedCliAccountFixtureForTests(
  profileDir: string,
  relPath: string,
  content: string,
): void {
  const fullPath = join(profileDir, relPath);
  mkdirSync(join(fullPath, '..'), { recursive: true });
  writeFileSync(fullPath, content, { mode: 0o600 });
}
