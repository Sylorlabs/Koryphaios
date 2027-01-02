import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveCliAccountById } from './cli-accounts';
import { whichBinary } from './cli-detection';
import { buildProviderCliEnv } from './cli-environment';

export interface QoderSource {
  binary: string;
  revision: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

function stamp(path: string): string | undefined {
  try {
    const stat = statSync(path);
    if (stat.isFile()) return [path, stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':');
  } catch {
    /* A missing file cannot identify a login. */
  }
  return undefined;
}

// Never let a token from the login shell override a selected file-backed account.
// Pin the config directory even for a sibling such as ~/.qoder2. HOME alone
// would make the CLI look inside ~/.qoder2/.qoder instead.
export function qoderSource(accountId?: string): QoderSource | undefined {
  const binary = whichBinary('qodercli');
  if (!binary) return;
  const executable = stamp(binary);
  if (!executable) return;
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const selected = accountId ? resolveCliAccountById('qoder', accountId, home) : null;
  if (accountId && (!selected?.profileDir || !selected.authFile)) return;
  const token = selected ? undefined : process.env.QODER_PERSONAL_ACCESS_TOKEN?.trim() || undefined;
  const config = selected ? dirname(selected.authFile) : process.env.QODER_CONFIG_DIR?.trim();
  const root = config ? resolve(config) : join(home, '.qoder');
  const credential = selected
    ? stamp(selected.authFile)
    : ['auth.json', 'credentials.json', 'settings.json']
        .map((file) => stamp(join(root, file)))
        .filter(Boolean)
        .join('|');
  if (!credential && !token) return;
  const revision = createHash('sha256')
    .update(JSON.stringify([executable, root, accountId, token, token ? undefined : credential]))
    .digest('hex');
  return {
    revision,
    binary,
    env: buildProviderCliEnv('qoder', {
      ...(selected && { HOME: selected.profileDir, USERPROFILE: selected.profileDir }),
      QODER_PERSONAL_ACCESS_TOKEN: token,
      QODER_CONFIG_DIR: config || !token ? root : undefined,
    }),
    args: config || !token ? ['--config-dir', root] : [],
  };
}
