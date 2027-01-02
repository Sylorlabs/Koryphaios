import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buildSoftJail } from '../collaboration/sandbox-runner';
import {
  canonicalizePath,
  hasHardLinks,
  hasUnexpectedOwner,
  isContainedBy,
} from '../runtime/platform';
import { whichBinary } from './cli-detection';
import { buildProviderCliEnv } from './cli-environment';
import { ensureManagedCliDirectory, type ManagedCliStorageOptions } from './managed-cli-storage';

// Qualified against @tencent-ai/codebuddy-code 2.168.2:
// FilePathServiceImpl.sharedDataPath + FileAuthenticationStorage.getAuthSavePath.
// These are the CLI's three HOME-relative layouts, NOT CODEBUDDY_CONFIG_DIR.
// Probe only the exact standalone product.json authentication.id in each layout;
// never enumerate the shared auth directory (it also holds other products).
const AUTH_DIRECTORIES = [
  join('Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
  join('AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
  join('.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
];
const AUTH_FILE = 'Tencent-Cloud.coding-copilot.info';
const AUTH_FILES = [AUTH_FILE, `${AUTH_FILE}.logged-out`];

/** Check only the CLI-owned standalone login and its logout marker. */
export function hasCodeBuddyCliLogin(home: string): boolean {
  return AUTH_DIRECTORIES.some((directory) => {
    const path = join(home, directory, AUTH_FILE);
    return existsSync(path) && !existsSync(`${path}.logged-out`);
  });
}

/**
 * CodeBuddy 2.168.2 reads TWO different environment keys, and they do not mean
 * the same thing:
 *
 * - `CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT` selects the product catalog
 *   (`product*.json`) the CLI loads.
 * - `CODEBUDDY_INTERNET_ENVIRONMENT` is what the model request router reads
 *   (`resolveModelRequestEndpoint`).
 *
 * Setting only the catalog key left the child resolving the banned
 * international host, so a live turn sat in SYN_SENT to www.codebuddy.ai while
 * Kory intended copilot.tencent.com. Both keys are written together, and
 * `CODEBUDDY_BASE_URL` is derived from the selected catalog so the endpoint
 * never depends on the catalog having finished loading.
 */
export const CODEBUDDY_ROUTING_ENV_KEYS = [
  'CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT',
  'CODEBUDDY_INTERNET_ENVIRONMENT',
  'CODEBUDDY_BASE_URL',
] as const;

const PRODUCT_FILE_BY_ENVIRONMENT: Record<string, string> = {
  internal: 'product.internal.json',
  selfhosted: 'product.selfhosted.json',
  ioa: 'product.ioa.json',
  cloudhosted: 'product.cloudhosted.json',
};

/** The product env value selects which product*.json the CLI itself uses. */
export function codeBuddyProductFileForEnvironment(value: string | undefined | null): string {
  const env = (value ?? '').trim();
  // The upstream international endpoint (www.codebuddy.ai) is banned and its
  // certificate no longer matches, so "external"/unset must not select the
  // international product file (and its unreachable endpoint). Default to the
  // reachable internal endpoint's catalog, exactly like running
  // `CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT=internal codebuddy`.
  if (!env || env === 'external') return PRODUCT_FILE_BY_ENVIRONMENT.internal;
  return PRODUCT_FILE_BY_ENVIRONMENT[env] ?? 'product.json';
}

/** Read the endpoint of a product catalog shipped with the installed CLI. */
export function readCodeBuddyProductEndpoint(
  productFile: string,
  bin: string | null = whichBinary('codebuddy'),
): string | null {
  if (!bin) return null;
  try {
    const real = realpathSync(bin);
    const pkgRoot = dirname(dirname(real));
    for (const dir of [pkgRoot, dirname(real)]) {
      const path = join(dir, productFile);
      if (!existsSync(path)) continue;
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as { endpoint?: unknown };
      if (typeof parsed.endpoint !== 'string') return null;
      const endpoint = parsed.endpoint.trim().replace(/\/+$/, '');
      return /^https?:\/\//.test(endpoint) ? endpoint : null;
    }
  } catch {
    // Unreadable catalog: the CLI falls back to its own resolution.
  }
  return null;
}

function resolveCodeBuddyInternetEnvironment(sourceEnv?: NodeJS.ProcessEnv): string {
  const requested =
    sourceEnv?.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT?.trim() ??
    process.env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT?.trim() ??
    '';
  return !requested || requested === 'external' ? 'internal' : requested;
}

function removeManagedAuthFile(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if ((!stat.isFile() && !stat.isSymbolicLink()) || hasUnexpectedOwner(stat)) {
    throw new Error('Unexpected CodeBuddy managed auth target');
  }
  // Also discards a private copy created by the CLI's atomic refresh/migration.
  // Each turn must resolve the real CLI login, not resurrect an old staged one.
  unlinkSync(path);
}

/** Stage links using metadata only. Credential contents stay owned by the CLI. */
export function stageCodeBuddyCliAuth(
  home: string,
  sourceHome = homedir(),
  storage: ManagedCliStorageOptions = {},
): string[] {
  if (isContainedBy(resolve(home), resolve(sourceHome))) {
    throw new Error('CodeBuddy requires a separate managed HOME');
  }
  ensureManagedCliDirectory(home, storage);
  const managedHome = canonicalizePath(home);
  const realHome = canonicalizePath(sourceHome);
  if (isContainedBy(managedHome, realHome)) {
    throw new Error('CodeBuddy requires a separate managed HOME');
  }

  // Retire only the links made by the old adapter. settings.json is executable
  // configuration (env/hooks/MCP), not an auth resource. Keep private files.
  for (const file of ['settings.json', '.credentials.json', 'auth.json']) {
    const target = join(home, file);
    if (!lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    if (resolve(dirname(target), readlinkSync(target)) !== join(sourceHome, '.codebuddy', file)) {
      throw new Error('Unexpected CodeBuddy managed configuration link');
    }
    unlinkSync(target);
  }

  const readonlyFiles: string[] = [];
  for (const directory of AUTH_DIRECTORIES) {
    for (const file of AUTH_FILES) {
      const source = join(realHome, directory, file);
      const target = join(home, directory, file);
      ensureManagedCliDirectory(dirname(target), storage);
      removeManagedAuthFile(target);
      const stat = lstatSync(source, { throwIfNoEntry: false });
      if (!stat) continue; // API-key-only and logged-out installations are valid.
      if (
        !stat.isFile() ||
        hasUnexpectedOwner(stat) ||
        hasHardLinks(stat) ||
        canonicalizePath(source) !== source
      ) {
        throw new Error('Unsafe CodeBuddy CLI auth resource');
      }
      symlinkSync(source, target, 'file');
      // wrapCommand accepts file bind targets too. Never mount Data/Public/auth
      // itself: that would expose sibling logins and credential backups.
      readonlyFiles.push(source);
    }
  }
  return readonlyFiles;
}

export function prepareCodeBuddyCliEnvironment(
  home: string,
  options: {
    filesystemIsolation?: boolean;
    sourceHome?: string;
    sourceEnv?: NodeJS.ProcessEnv;
    storage?: ManagedCliStorageOptions;
  } = {},
): {
  env: NodeJS.ProcessEnv;
  configDirs: string[];
  readonlyConfigDirs: string[];
  cleanup: () => void;
} {
  const readonlyConfigDirs = stageCodeBuddyCliAuth(home, options.sourceHome, options.storage);
  const internetEnvironment = resolveCodeBuddyInternetEnvironment(options.sourceEnv);
  const productFile = codeBuddyProductFileForEnvironment(internetEnvironment);
  const endpoint = readCodeBuddyProductEndpoint(productFile);
  const env = buildProviderCliEnv(
    'codebuddy',
    {
      CODEBUDDY_CONFIG_DIR: home,
      HOME: home,
      USERPROFILE: home,
      CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: internetEnvironment,
      CODEBUDDY_INTERNET_ENVIRONMENT: internetEnvironment,
      // Do not let ambient overrides silently replace the catalog/endpoint.
      ACC_PRODUCT_CONFIG_PATH: undefined,
      CODEBUDDY_BASE_URL: endpoint ?? undefined,
    },
    options.sourceEnv,
  );
  const soft = options.filesystemIsolation ? buildSoftJail(env) : undefined;
  if (soft) {
    Object.assign(env, soft.env, { HOME: home, USERPROFILE: home });
  }
  // Keep the HOME-relative auth links reachable after soft-jail construction,
  // while retaining and mounting its private TMP/XDG roots on Linux as well.
  return {
    env,
    configDirs: [home, ...(soft?.env.HOME ? [soft.env.HOME] : [])],
    readonlyConfigDirs,
    cleanup: soft?.cleanup ?? (() => {}),
  };
}
