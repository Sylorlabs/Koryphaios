// DeepAI Code runtime locator, cached-catalog parser, and env builder.
//
// DeepAI Code (org.deepai.code, verified v0.3.61) is an Electron desktop app
// whose bundled CLI is exposed through a shim at `~/.deepai-code/bin/deepai`.
// The shim execs the app's Helper binary with
// `app.asar/apps/server/dist/bin.mjs`. Verified surface (from
// `deepai chat --help` and the live cache):
//
//   deepai chat -p "<message>" --output-format stream-json --model <id>
//               [--mode ask|accept-edits|auto|plan|full-access]
//   - "Piped input is added after it" — stdin is appended to the -p message.
//
// The non-secret model catalog lives at `~/.deepai-code/caches/deepai.json`:
// a top-level object whose `models[]` entries carry `slug`, `name`,
// `contextWindow`, `theosPerRequest`, and
// `capabilities.optionDescriptors[]` (a `thinking` select with real options
// such as off/minimal/low/medium/high/xhigh/max). There is no per-model
// max-output field in the catalog, so `maxOutputTokens` stays 0 ("unknown",
// the same sentinel cursor.ts uses) rather than an invented number.
//
// Theos are DeepAI credits charged per request, not USD per token. They are
// surfaced verbatim via `creditsLabel` ("Free" for 0 theos, "<n> theos/req"
// otherwise) following the `ModelDef.creditsLabel` contract; USD cost fields
// are left unset for paid models and set to 0 only for free models.
//
// Credentials: `~/.deepai-code/userdata/secrets/deepai-account.bin` is an
// opaque encrypted account blob. Koryphaios checks its existence ONLY — it
// never reads, copies, logs, or decrypts it.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ModelDef } from '@koryphaios/shared';
import { executableSuffixes, isMac, isWindows } from '../runtime/platform';

/**
 * Official DeepAI Code download page, verified live on deepai.org
 * ("https://deepai.org/download/deepai-code/mac-apple-silicon" — HTTP 302 to
 * the installer; other platforms hang off the same prefix). The guessed
 * https://deepai.org/code returns 404, so it is deliberately not used.
 */
export const DEEPAI_CODE_DOWNLOAD_URL = 'https://deepai.org/download/deepai-code/mac-apple-silicon';

export interface DeepAiCodeInstallation {
  /** Path to the .app bundle / install root, when found. */
  appPath?: string;
  /** Path to the `deepai` CLI shim, when found (`~/.deepai-code/bin/deepai`). */
  cliPath?: string;
  /** DeepAI Code data home (`~/.deepai-code`). */
  dataHome: string;
  /** Non-secret cached catalog (`<dataHome>/caches/deepai.json`). */
  cachePath: string;
  /** Encrypted account blob — existence checked only, never read. */
  accountPath: string;
  /** Whether the encrypted account blob exists (existence only). */
  hasAccountFile: boolean;
  /** `CFBundleShortVersionString` from Info.plist (macOS), else '0.0.0'. */
  releaseVersion: string;
}

interface DeepAiCachedModelRaw {
  slug?: unknown;
  name?: unknown;
  contextWindow?: unknown;
  theosPerRequest?: unknown;
  isDefault?: unknown;
  capabilities?: {
    optionDescriptors?: Array<{
      id?: unknown;
      options?: Array<{ id?: unknown; isDefault?: unknown }>;
    }>;
  };
}

/** Read `CFBundleShortVersionString` from a macOS Info.plist without spawning. */
function readMacPlistVersion(appPath: string): string {
  try {
    const plistPath = join(appPath, 'Contents', 'Info.plist');
    if (!existsSync(plistPath)) return '0.0.0';
    const raw = readFileSync(plistPath, 'utf8');
    const match = raw.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
    return match?.[1]?.trim() || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function deepAiDataHome(): string {
  return process.env.DEEPAI_CODE_HOME?.trim() || join(homedir(), '.deepai-code');
}

function appCandidates(): string[] {
  const override = process.env.DEEPAI_CODE_APP_PATH?.trim();
  const candidates: string[] = [];
  if (override) candidates.push(override);
  if (isMac()) {
    candidates.push('/Applications/DeepAI Code.app', join(homedir(), 'Applications', 'DeepAI Code.app'));
  } else if (isWindows()) {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
    candidates.push(
      join(localAppData, 'Programs', 'DeepAI Code'),
      join(localAppData, 'DeepAI Code'),
      join(programFiles, 'DeepAI Code'),
    );
  } else {
    candidates.push(
      '/opt/deepai-code',
      '/usr/lib/deepai-code',
      join(homedir(), '.local', 'share', 'deepai-code'),
    );
  }
  return candidates;
}

function locateCliShim(dataHome: string): string | undefined {
  const binDir = join(dataHome, 'bin');
  for (const suffix of executableSuffixes()) {
    const candidate = join(binDir, `deepai${suffix}`);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Locate the DeepAI Code install: app bundle (macOS / Windows / Linux
 * candidates), the `~/.deepai-code/bin/deepai` CLI shim, the Info.plist
 * version (read, never spawned), and — by existence only — the encrypted
 * account blob. Returns null when neither the app nor the CLI shim is found.
 */
export function locateDeepAiCodeInstall(): DeepAiCodeInstallation | null {
  const dataHome = deepAiDataHome();
  const cliPath = locateCliShim(dataHome);
  const appPath = appCandidates().find((candidate) => existsSync(candidate));

  if (!appPath && !cliPath) return null;

  const accountPath = join(dataHome, 'userdata', 'secrets', 'deepai-account.bin');
  return {
    ...(appPath ? { appPath } : {}),
    ...(cliPath ? { cliPath } : {}),
    dataHome,
    cachePath: join(dataHome, 'caches', 'deepai.json'),
    accountPath,
    hasAccountFile: existsSync(accountPath),
    releaseVersion: appPath && isMac() ? readMacPlistVersion(appPath) : '0.0.0',
  };
}

/** Real thinking levels from a catalog entry's `thinking` option descriptor, minus `off`. */
function thinkingLevels(raw: DeepAiCachedModelRaw): string[] {
  const descriptors = raw.capabilities?.optionDescriptors;
  if (!Array.isArray(descriptors)) return [];
  const thinking = descriptors.find((d) => d?.id === 'thinking');
  if (!thinking || !Array.isArray(thinking.options)) return [];
  const levels: string[] = [];
  for (const option of thinking.options) {
    const id = typeof option?.id === 'string' ? option.id.trim() : '';
    if (!id || id === 'off') continue;
    if (!levels.includes(id)) levels.push(id);
  }
  return levels;
}

function parseTheos(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Parse the non-secret cached catalog at `~/.deepai-code/caches/deepai.json`
 * (`models[]`) into `ModelDef[]`. Real context windows and thinking options
 * are carried through; 0-theos models are represented as free. Returns `[]`
 * on a missing or corrupt cache — never throws.
 */
export function readDeepAiCodeCachedModels(cachePath?: string): ModelDef[] {
  const path = cachePath ?? join(deepAiDataHome(), 'caches', 'deepai.json');
  let parsed: unknown;
  try {
    if (!existsSync(path)) return [];
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return [];
  }

  const rawModels: DeepAiCachedModelRaw[] | undefined = Array.isArray(parsed)
    ? (parsed as DeepAiCachedModelRaw[])
    : Array.isArray((parsed as { models?: unknown })?.models)
      ? ((parsed as { models: DeepAiCachedModelRaw[] }).models)
      : undefined;
  if (!rawModels) return [];

  const seen = new Set<string>();
  const out: ModelDef[] = [];
  for (const raw of rawModels) {
    if (!raw || typeof raw !== 'object') continue;
    const slug = typeof raw.slug === 'string' ? raw.slug.trim() : '';
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const contextWindow =
      typeof raw.contextWindow === 'number' && Number.isFinite(raw.contextWindow) && raw.contextWindow > 0
        ? Math.floor(raw.contextWindow)
        : 0;
    const levels = thinkingLevels(raw);
    const theos = parseTheos(raw.theosPerRequest);
    const isFree = theos === 0;

    out.push({
      id: slug,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : slug,
      provider: 'deepai-code',
      contextWindow,
      // The catalog publishes no output limit; 0 is the "unknown" sentinel
      // (cursor.ts precedent), never a fabricated number.
      maxOutputTokens: 0,
      ...(isFree ? { costPerMInputTokens: 0, costPerMOutputTokens: 0 } : {}),
      canReason: levels.length > 0,
      ...(levels.length > 0 ? { reasoningLevels: levels } : {}),
      supportsAttachments: false,
      supportsStreaming: true,
      ...(theos !== undefined
        ? { creditsLabel: isFree ? 'Free' : `${theos} theos/req` }
        : {}),
    });
  }
  return out;
}

/** Env keys safe to forward to the DeepAI CLI shim — never provider secrets. */
const SAFE_ENV_KEYS = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'windir',
  'PATHEXT',
] as const;

/**
 * Build a minimal env for spawning the `deepai` shim: an allowlist of safe
 * host keys from `baseEnv`, plus `T3CODE_HOME` pinned to the data home (the
 * shim's own contract) and the shim's bin dir on PATH.
 */
export function buildDeepAiCodeEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  dataHome: string = deepAiDataHome(),
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = baseEnv[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  env.T3CODE_HOME = dataHome;
  const binDir = join(dataHome, 'bin');
  const separator = isWindows() ? ';' : ':';
  env.PATH = env.PATH ? `${binDir}${separator}${env.PATH}` : binDir;
  return env;
}
