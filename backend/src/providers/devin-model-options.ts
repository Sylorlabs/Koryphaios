import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { discardTree } from '../runtime/discard-tree';
import { isUnix } from '../runtime/platform';
import { AcpClient } from './acp/client';
import type { AcpConfigOption } from './acp/protocol';
import { resolveCliAccountById } from './cli-accounts';
import { buildProviderCliEnv } from './cli-environment';
import { ensureManagedCliDirectory, writeManagedCliFile } from './managed-cli-storage';
import { terminateChildProcess } from './terminate-child';

const DEVIN_ACP_CATALOG_TIMEOUT_MS = 12_000;
const DEVIN_CATALOG_MAX_BYTES = 2 * 1024 * 1024;
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,179}$/i;

export type DevinLogin =
  | { authFile: string; accountId?: string; revision: string }
  | {
      authFile?: undefined;
      accountId?: undefined;
      revision: string;
      credentials: NodeJS.ProcessEnv;
    };

/** Select a single credential source for both discovery and dispatch. */
export function resolveDevinLogin(accountId?: string): DevinLogin | undefined {
  const authFile = accountId
    ? resolveCliAccountById('devin', accountId)?.authFile
    : join(
        process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || homedir(),
        '.local',
        'share',
        'devin',
        'credentials.toml',
      );
  if (authFile) {
    try {
      const stat = statSync(authFile);
      if (stat.isFile()) {
        return {
          authFile,
          accountId,
          revision: `${authFile}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`,
        };
      }
    } catch {
      // An explicitly selected login must never fall through to another source.
    }
  }
  if (accountId) return undefined;
  if (process.env.COGNITION_API_KEY?.trim() || process.env.DEVIN_API_KEY?.trim()) {
    return {
      revision: createHash('sha256')
        .update(JSON.stringify([process.env.COGNITION_API_KEY, process.env.DEVIN_API_KEY]))
        .digest('hex'),
      credentials: {
        COGNITION_API_KEY: process.env.COGNITION_API_KEY,
        DEVIN_API_KEY: process.env.DEVIN_API_KEY,
      },
    };
  }
  return undefined;
}

export function devinLoginEnv(login: DevinLogin): NodeJS.ProcessEnv {
  return {
    COGNITION_API_KEY: undefined,
    DEVIN_API_KEY: undefined,
    ...('credentials' in login ? login.credentials : {}),
  };
}

interface DevinSelectableModel {
  id: string;
  name: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface DevinModelOptions {
  optionId: string;
  currentModel: string | undefined;
  models: DevinSelectableModel[];
}

/** The ACP model selector is the same option set the Devin UI can select.
 * The discovery command's catalog is considerably broader. */
export function devinModelOptions(
  options: AcpConfigOption[] | undefined,
): DevinModelOptions | undefined {
  const option = options?.find((item) => item?.category === 'model' || item?.id === 'model');
  if (
    !option ||
    option.type !== 'select' ||
    typeof option.id !== 'string' ||
    !Array.isArray(option.options)
  )
    return undefined;
  const models = new Map<string, DevinSelectableModel>();
  const add = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    const row = value as { value?: unknown; name?: unknown };
    if (typeof row.value !== 'string' || !MODEL_ID.test(row.value)) return;
    const name =
      typeof row.name === 'string' && row.name.trim() ? row.name.trim().slice(0, 160) : row.value;
    models.set(row.value, { id: row.value, name });
  };
  for (const entry of option.options) {
    const group = entry as { options?: unknown } | null;
    if (Array.isArray(group?.options)) {
      for (const child of group.options) add(child);
    } else {
      add(entry);
    }
  }
  return {
    optionId: option.id,
    currentModel: typeof option.currentValue === 'string' ? option.currentValue : undefined,
    models: [...models.values()],
  };
}

/** A metadata lookup may enrich an offered exact UID, but cannot add a model,
 * widen its variant set, or replace its ACP-reported display name. */
export function enrichDevinModelOptions(
  models: DevinSelectableModel[],
  discovery: unknown,
): DevinSelectableModel[] {
  const families = (discovery as { families?: unknown } | null)?.families;
  if (!Array.isArray(families)) return models;
  const metadata = new Map<string, { contextWindow?: number; maxOutputTokens?: number }>();
  const offered = new Set(models.map((model) => model.id));
  const positiveInteger = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
  for (const family of families) {
    if (!Array.isArray(family?.variants)) continue;
    for (const row of family.variants) {
      if (!row || !offered.has(row.model_uid)) continue;
      metadata.set(row.model_uid, {
        contextWindow: positiveInteger(row.max_context_tokens),
        maxOutputTokens: positiveInteger(row.max_output_tokens),
      });
    }
  }
  return models.map((model) => ({ ...model, ...metadata.get(model.id) }));
}

function readDevinDiscovery(binary: string, cwd: string, env: NodeJS.ProcessEnv): Promise<unknown> {
  return new Promise((resolve) => {
    const child = spawn(
      binary,
      ['models', 'list', '--format', 'json', '--process-model', 'in-process'],
      {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: isUnix(),
      },
    );
    const chunks: Buffer[] = [];
    let bytes = 0;
    const stop = () => {
      clearTimeout(timer);
      void terminateChildProcess(child, { label: 'devin' });
      resolve(undefined);
    };
    const timer = setTimeout(stop, DEVIN_ACP_CATALOG_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > DEVIN_CATALOG_MAX_BYTES) {
        stop();
        return;
      }
      chunks.push(chunk);
    });
    child.once('error', stop);
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && bytes <= DEVIN_CATALOG_MAX_BYTES) {
        try {
          resolve(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')));
          return;
        } catch {
          // Older installations may not support structured discovery.
        }
      }
      resolve(undefined);
    });
  });
}

/** Open a disposable local session with zero MCP servers and zero prompts.
 * A copied login prevents the probe from touching the CLI's original state. */
export async function probeDevinModelOptions(
  binary: string,
  login: DevinLogin,
): Promise<DevinModelOptions | undefined> {
  const root = mkdtempSync(join(tmpdir(), 'kory-devin-model-options-'));
  let client: AcpClient | undefined;
  try {
    const config = join(root, 'config');
    const data = join(root, 'data');
    const workspace = join(root, 'workspace');
    ensureManagedCliDirectory(workspace, { root });
    if (login.authFile) {
      const credentialDir = join(data, 'devin');
      ensureManagedCliDirectory(credentialDir, { root });
      writeManagedCliFile(
        join(credentialDir, 'credentials.toml'),
        readFileSync(login.authFile),
        {},
        { root },
      );
    }
    const env = buildProviderCliEnv('devin', {
      ...devinLoginEnv(login),
      HOME: root,
      USERPROFILE: root,
      DEVIN_CONFIG_DIR: config,
      XDG_CONFIG_HOME: config,
      XDG_DATA_HOME: data,
      XDG_CACHE_HOME: join(root, 'cache'),
      XDG_STATE_HOME: join(root, 'state'),
      NO_COLOR: '1',
      TERM: 'dumb',
    });
    client = new AcpClient({
      command: binary,
      args: ['acp', '--process-model', 'in-process'],
      cwd: workspace,
      env,
      providerName: 'devin',
      label: 'Devin',
      permissionProfile: 'bridge-only',
      requestTimeoutMs: DEVIN_ACP_CATALOG_TIMEOUT_MS,
    });
    const init = await client.connect();
    if (init.protocolVersion !== 1) return undefined;
    const session = await client.newSession({ cwd: workspace, mcpServers: [] });
    const offered = devinModelOptions(session.configOptions);
    if (!offered?.models.length) return undefined;
    // Failure to read metadata does not invalidate a model the selector offered.
    const discovery = await readDevinDiscovery(binary, workspace, env).catch(() => undefined);
    return { ...offered, models: enrichDevinModelOptions(offered.models, discovery) };
  } finally {
    await client?.disconnect().catch(() => undefined);
    discardTree(root);
  }
}
