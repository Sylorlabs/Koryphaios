import { createHmac, randomBytes } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { discardTree } from '../runtime/discard-tree';
import { hasUnexpectedOwner, hasHardLinks } from '../runtime/platform';
import { resolveCliAccountById } from './cli-accounts';
import { buildProviderCliEnv } from './cli-environment';
import { ensureManagedCliDirectory, writeManagedCliFile } from './managed-cli-storage';

/** A catalog can retain this handle without retaining a copy of the login. */
export interface CursorLogin {
  readonly revision: string;
  readonly accountId?: string;
}

const revisionKey = randomBytes(32);

interface CursorAuth {
  revision: string;
  apiKey?: string;
  config?: string;
}

// Only transfer authentication. A user's rules, workspace grants, model
// defaults and personal MCP configuration belong to their interactive CLI.
function readAuthConfig(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || hasUnexpectedOwner(stat) || hasHardLinks(stat) || stat.size > 1024 * 1024) {
    throw new Error('Invalid Cursor login file.');
  }
  const authInfo: unknown = JSON.parse(readFileSync(path, 'utf8'))?.authInfo;
  if (
    !authInfo ||
    typeof authInfo !== 'object' ||
    Array.isArray(authInfo) ||
    !Object.keys(authInfo).length
  ) {
    throw new Error('Cursor login missing.');
  }
  return JSON.stringify({ authInfo });
}

function cursorAuth(accountId?: string): CursorAuth | undefined {
  try {
    const revision = createHmac('sha256', revisionKey);
    const home = process.env.HOME || process.env.USERPROFILE || homedir();
    // Match Cursor login detection for the unpinned provider. A profile pin
    // always wins, even when the parent process has a different API key.
    if (accountId === undefined) {
      const apiKey = process.env.CURSOR_API_KEY?.trim();
      if (apiKey)
        return { revision: revision.update('env\0').update(apiKey).digest('hex'), apiKey };
    }
    const account =
      accountId === undefined ? undefined : resolveCliAccountById('cursor', accountId, home);
    if (accountId !== undefined && (!account?.profileDir || !account.authFile)) return undefined;
    const profile = account?.profileDir ?? join(home, '.cursor');
    const directory = lstatSync(profile);
    if (!directory.isDirectory() || hasUnexpectedOwner(directory)) return undefined;
    const direct = readAuthConfig(join(profile, 'cli-config.json'));
    let nested: string | undefined;
    if (account?.source === 'cli-managed') {
      const cursorDir = join(profile, '.cursor');
      const stat = lstatSync(cursorDir, { throwIfNoEntry: false });
      if (stat && (!stat.isDirectory() || hasUnexpectedOwner(stat))) return undefined;
      nested = readAuthConfig(join(cursorDir, 'cli-config.json'));
      if (direct && nested && direct !== nested) return undefined;
    }
    const config = nested ?? direct;
    if (!config) return undefined;
    revision.update(JSON.stringify([accountId, profile, config]));
    return { revision: revision.digest('hex'), config };
  } catch {
    // JSON errors may quote credentials. A missing or unreadable pin is
    // unavailable, never permission to try the default login.
    return undefined;
  }
}

export function resolveCursorLogin(accountId?: string): CursorLogin | undefined {
  const auth = cursorAuth(accountId);
  return auth && { revision: auth.revision, accountId };
}

export function stageCursorHome(login: CursorLogin): {
  home: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
} {
  const auth = cursorAuth(login.accountId);
  if (!auth || auth.revision !== login.revision) {
    throw new Error('The Cursor login changed. Refresh models before retrying.');
  }
  const dataDir = resolve(process.env.KORYPHAIOS_DATA_DIR?.trim() || homedir());
  const root = basename(dataDir) === '.koryphaios' ? dataDir : join(dataDir, '.koryphaios');
  const parent = ensureManagedCliDirectory(join(root, 'cursor-runs'));
  const home = mkdtempSync(join(parent, 'run-'));
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    discardTree(home);
  };
  try {
    // Cover both config locations without relying on which one a particular
    // CLI release checks first. No symlinks point back to the live login.
    const nested = ensureManagedCliDirectory(join(home, '.cursor'));
    if (auth.config) {
      for (const dir of [home, nested])
        writeManagedCliFile(join(dir, 'cli-config.json'), auth.config);
    }
    const env = buildProviderCliEnv('cursor', {
      HOME: home,
      USERPROFILE: home,
      CURSOR_CONFIG_DIR: home,
      CURSOR_API_KEY: auth.apiKey,
      // Catalog probes have no grant. The adapter supplies each turn's
      // session and grant through that invocation's own MCP configuration.
      KORY_BRIDGE_AUTH_FILE: undefined,
      KORY_SESSION_ID: undefined,
    });
    return { home, env, cleanup };
  } catch {
    cleanup();
    throw new Error('Could not prepare the private Cursor home.');
  }
}
