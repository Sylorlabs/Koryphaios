// Freecode Desktop / CLI runtime locator, install detector, and usage parser.
//
// Freecode ships its Electron desktop shell around a standalone, zero-Electron
// ES module (`Contents/Resources/app/local/runtime.mjs`) that drives the bundled
// native OpenCode v2 engine (`Contents/Resources/engine/opencode.exe`).
//
// Why Desktop is preferred over the CLI:
//   - CLI mode (`FREECODE_CLIENT=terminal`) allocates a fresh per-PID
//     `engineRoot`, picks an ephemeral port, runs `endAbandonedLaunches`, and
//     filters the catalog down to 3 models. It also rejects non-TTY/headless use.
//   - Desktop mode (`FREECODE_CLIENT=desktop`) reuses one persistent warm engine
//     and local HTTP relay, and unlocks the full `fundedModels()` catalog plus
//     subagents, todo, neonStepRetry, and full `/usage` telemetry.
//
// Fallback for CLI-only users:
//   - If `/Applications/freecode.app` is absent but a standalone CLI or
//     `~/.freecode/terminal-npm` install exists, we still locate its bundled
//     `engine/opencode.exe` and `@freecode/tui-v2` plugin and point them at a
//     persistent XDG root so CLI-only users avoid the per-PID startup penalty.
//
// Reasoning / effort levels:
//   - Freecode's `engineModelConfig` sets flat model specs with
//     `limit: { context: 200000, output: 32768 }` and NO `variants`, `effort`,
//     or `thinking` budget fields. We never fabricate fake effort selectors.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { providerLog } from '../logger';
import type { ModelDef } from '@koryphaios/shared';
import { isMac, isWindows, findExecutableOnPath } from '../runtime/platform';

export type FreecodeInstallKind = 'desktop' | 'cli';

export interface FreecodeInstallation {
  kind: FreecodeInstallKind;
  /** Root directory containing `engine/opencode.exe`, `app/`, `tools/`. */
  resourcesPath: string;
  /** Path to `.app` bundle on macOS (or install root). */
  appPath?: string;
  /** Present on desktop installs: standalone headless ESM runtime (zero Electron imports). */
  runtimeModulePath?: string;
  /** Bundled OpenCode v2 engine binary. */
  engineBinaryPath: string;
  /** Optional bundled ripgrep / tool path. */
  bundledToolsPath?: string;
  /** Path to `@freecode/tui-v2` plugin directory if present. */
  tuiPluginPath?: string;
  /** Release version read from Info.plist or terminal.json (never secrets). */
  releaseVersion: string;
  /** Auth root where Freecode stores its own `session.json` (never read/copied by Koryphaios). */
  authRoot: string;
  /** Whether a login `session.json` file exists (existence check only). */
  hasSessionFile: boolean;
  /** Shared XDG data root for `opencode.db`. */
  xdgDataHome: string;
}

export interface FreecodeFundedModelEntry {
  id: string;
  label: string;
}

export interface FreecodeAccountUsageRaw {
  today?: {
    usedRatio?: number;
    resetsAt?: string;
  };
  activity?: {
    windowDays?: number;
    days?: Array<{
      day: string;
      active: boolean;
      tokens?: number;
    }>;
  };
  totals?: {
    messages?: number;
    tokens?: number;
  };
  memberSince?: string;
}

export interface FreecodeUsageSummary {
  dailyUsedPercent?: number;
  dailyResetsAt?: number | null;
  totalMessages: number;
  totalTokens: number;
  windowDays: number;
  activeDays: number;
  memberSince?: string;
  days: Array<{ day: string; active: boolean; tokens: number }>;
}

/** Verified flat limits from Freecode `runtime.mjs` `FUNDED_MODEL_LIMITS`. */
export const FREECODE_DEFAULT_CONTEXT_WINDOW = 200_000;
export const FREECODE_DEFAULT_MAX_OUTPUT = 32_768;

/** Port Freecode Desktop's warm engine listens on (its `service.json` default). */
export const FREECODE_DESKTOP_DEFAULT_PORT = 49580;
/**
 * @deprecated Koryphaios must never bind its own competing engine port:
 * `runtime.mjs` persists the port in Desktop's shared `service.json` and
 * restarts the daemon when it changes, so a second port fights the running
 * Desktop app. Kept only so existing imports keep resolving; new code uses
 * {@link FREECODE_DESKTOP_DEFAULT_PORT} (attach) instead.
 */
export const FREECODE_KORY_ENGINE_PORT = 49588;

/** Recommended download guidance shown during provider connect. */
export const FREECODE_DOWNLOAD_HINT =
  'Install the Freecode desktop app (recommended — full model catalog, warm engine, and usage telemetry) or the Freecode CLI.';

/** Known baseline funded models shipped inside Freecode `runtime.mjs`. */
export const FREECODE_BASELINE_DESKTOP_MODELS: readonly FreecodeFundedModelEntry[] = [
  { id: 'free', label: 'DeepSeek 4.1 Flash 10-17' },
  { id: 'muse-ember', label: 'Muse Ember 1.1' },
  { id: 'gpt-astra', label: 'GPT-6.3 Astra' },
  { id: 'gemini-neon', label: 'Gemini 4 Neon' },
] as const;

/** Models exposed in terminal-only mode (fallback when desktop app is not installed). */
export const FREECODE_TERMINAL_MODEL_IDS = new Set<string>([
  'free',
  'muse-ember',
  'gpt-astra',
  'gemini-neon',
]);

/** Supported Freecode approval / context modes. */
export type FreecodeApprovalMode = 'ask' | 'auto' | 'full';

/** Read `CFBundleShortVersionString` / `CFBundleVersion` from Info.plist on macOS without spawning. */
function readMacPlistVersion(appPath: string): string {
  try {
    const plistPath = join(appPath, 'Contents', 'Info.plist');
    if (!existsSync(plistPath)) return '0.1.0';
    const raw = readFileSync(plistPath, 'utf8');
    const shortMatch = raw.match(
      /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/,
    );
    if (shortMatch?.[1]) return shortMatch[1].trim();
  } catch {
    // Fall back to default version string.
  }
  return '0.1.0';
}

function readTerminalJsonVersion(resourcesPath: string): string {
  try {
    const jsonPath = join(resourcesPath, 'terminal.json');
    if (!existsSync(jsonPath)) return '0.1.0';
    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim()
      ? parsed.version.trim()
      : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function desktopAppCandidates(): string[] {
  const override = process.env.FREECODE_APP_PATH?.trim();
  const candidates: string[] = [];
  if (override) candidates.push(override);

  if (isMac()) {
    candidates.push('/Applications/freecode.app', join(homedir(), 'Applications', 'freecode.app'));
  } else if (isWindows()) {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    candidates.push(join(localAppData, 'Programs', 'freecode'));
  } else {
    candidates.push(
      '/opt/freecode',
      '/usr/lib/freecode',
      join(homedir(), '.local', 'share', 'freecode'),
    );
  }
  return candidates;
}

/** Locate the Freecode desktop app bundle and verify its headless runtime + engine exist. */
export function locateFreecodeDesktopApp(): FreecodeInstallation | null {
  const home = homedir();
  const freecodeHome = process.env.FREECODE_HOME?.trim();
  const baseNative = freecodeHome || join(home, '.freecode', 'native');
  const authRoot = join(baseNative, 'desktop');
  const xdgDataHome = join(baseNative, 'data');

  for (const appPath of desktopAppCandidates()) {
    const resourcesPath = isMac() ? join(appPath, 'Contents', 'Resources') : join(appPath, 'resources');
    const runtimeModulePath = join(resourcesPath, 'app', 'local', 'runtime.mjs');
    const engineBinaryPath = join(resourcesPath, 'engine', 'opencode.exe');
    if (!existsSync(runtimeModulePath) || !existsSync(engineBinaryPath)) continue;

    const toolsDir = join(resourcesPath, 'tools');
    const tuiPluginDir = join(resourcesPath, 'app', 'node_modules', '@freecode', 'tui-v2');
    const releaseVersion = isMac()
      ? readMacPlistVersion(appPath)
      : readTerminalJsonVersion(resourcesPath);

    return {
      kind: 'desktop',
      resourcesPath,
      appPath,
      runtimeModulePath,
      engineBinaryPath,
      bundledToolsPath: existsSync(toolsDir) ? toolsDir : undefined,
      tuiPluginPath: existsSync(tuiPluginDir) ? tuiPluginDir : undefined,
      releaseVersion,
      authRoot,
      hasSessionFile: existsSync(join(authRoot, 'session.json')),
      xdgDataHome,
    };
  }
  return null;
}

/** Locate a standalone Freecode CLI / `~/.freecode/terminal-npm` install as fallback. */
export function locateFreecodeCliInstall(): FreecodeInstallation | null {
  const home = homedir();
  const freecodeHome = process.env.FREECODE_HOME?.trim();
  const baseNative = freecodeHome || join(home, '.freecode', 'native');
  const authRoot = join(baseNative, 'terminal');
  const xdgDataHome = join(baseNative, 'data');

  // 1. Check `~/.freecode/terminal-npm/<version>/<platform-arch>/<hash>/terminal/`
  const npmRoot = join(home, '.freecode', 'terminal-npm');
  if (existsSync(npmRoot)) {
    try {
      const versions = readdirSync(npmRoot).sort().reverse();
      for (const version of versions) {
        const verDir = join(npmRoot, version);
        const platforms = readdirSync(verDir);
        for (const plat of platforms) {
          const platDir = join(verDir, plat);
          const hashes = readdirSync(platDir);
          for (const hash of hashes) {
            const resourcesPath = join(platDir, hash, 'terminal');
            const engineBinaryPath = join(resourcesPath, 'engine', 'opencode.exe');
            if (!existsSync(engineBinaryPath)) continue;
            const toolsDir = join(resourcesPath, 'tools');
            const tuiPluginDir = join(resourcesPath, 'app', 'node_modules', '@freecode', 'tui-v2');
            return {
              kind: 'cli',
              resourcesPath,
              engineBinaryPath,
              bundledToolsPath: existsSync(toolsDir) ? toolsDir : undefined,
              tuiPluginPath: existsSync(tuiPluginDir) ? tuiPluginDir : undefined,
              releaseVersion: readTerminalJsonVersion(resourcesPath),
              authRoot,
              hasSessionFile: existsSync(join(authRoot, 'session.json')),
              xdgDataHome,
            };
          }
        }
      }
    } catch {
      // Continue to PATH lookup.
    }
  }

  // 2. Check `freecode` on PATH and resolve its sibling resources folder.
  const cliBin = findExecutableOnPath('freecode');
  if (cliBin) {
    const resourcesPath = dirname(dirname(cliBin));
    const engineBinaryPath = join(resourcesPath, 'engine', 'opencode.exe');
    if (existsSync(engineBinaryPath)) {
      const toolsDir = join(resourcesPath, 'tools');
      const tuiPluginDir = join(resourcesPath, 'app', 'node_modules', '@freecode', 'tui-v2');
      return {
        kind: 'cli',
        resourcesPath,
        engineBinaryPath,
        bundledToolsPath: existsSync(toolsDir) ? toolsDir : undefined,
        tuiPluginPath: existsSync(tuiPluginDir) ? tuiPluginDir : undefined,
        releaseVersion: readTerminalJsonVersion(resourcesPath),
        authRoot,
        hasSessionFile: existsSync(join(authRoot, 'session.json')),
        xdgDataHome,
      };
    }
  }

  return null;
}

/** Prefer the desktop app when installed; seamlessly fall back to the standalone CLI. */
export function locateFreecodeInstallation(): FreecodeInstallation | null {
  return locateFreecodeDesktopApp() ?? locateFreecodeCliInstall();
}

/** Convert Freecode funded catalog entries into Koryphaios `ModelDef` records. */
export function modelsFromFreecodeCatalog(
  entries: readonly FreecodeFundedModelEntry[],
  installKind: FreecodeInstallKind,
): ModelDef[] {
  const seen = new Set<string>();
  const out: ModelDef[] = [];

  for (const entry of entries) {
    const id = entry.id.trim();
    if (!id || seen.has(id)) continue;
    if (installKind === 'cli' && !FREECODE_TERMINAL_MODEL_IDS.has(id)) continue;
    seen.add(id);

    out.push({
      id,
      name: entry.label?.trim() || id,
      provider: 'freecode-desktop',
      contextWindow: FREECODE_DEFAULT_CONTEXT_WINDOW,
      maxOutputTokens: FREECODE_DEFAULT_MAX_OUTPUT,
      supportsAttachments: true,
      supportsStreaming: true,
      // Verified in Freecode runtime.mjs `engineModelConfig`:
      // funded models currently carry no `variants`/`effort`/`thinking` budget knob.
      canReason: false,
      costPerMInputTokens: 0,
      costPerMOutputTokens: 0,
    });
  }

  return out;
}

/** Parse Freecode's `/usage` `AccountUsage` payload into normalized Koryphaios usage/quota metrics. */
export function parseFreecodeAccountUsage(raw: FreecodeAccountUsageRaw | null | undefined): FreecodeUsageSummary | null {
  if (!raw || typeof raw !== 'object') return null;

  const usedRatio = raw.today?.usedRatio;
  const dailyUsedPercent =
    typeof usedRatio === 'number' && Number.isFinite(usedRatio)
      ? Math.max(0, Math.min(100, Math.round(usedRatio * 100)))
      : undefined;

  let dailyResetsAt: number | null = null;
  if (typeof raw.today?.resetsAt === 'string' && raw.today.resetsAt.trim()) {
    const parsed = Date.parse(raw.today.resetsAt);
    if (Number.isFinite(parsed)) dailyResetsAt = parsed;
  }

  const days = Array.isArray(raw.activity?.days)
    ? raw.activity.days
        .filter((d): d is { day: string; active: boolean; tokens?: number } =>
          Boolean(d && typeof d.day === 'string' && typeof d.active === 'boolean'),
        )
        .map((d) => ({
          day: d.day,
          active: d.active,
          tokens: typeof d.tokens === 'number' && Number.isFinite(d.tokens) ? d.tokens : 0,
        }))
    : [];

  const activeDays = days.filter((d) => d.active).length;

  return {
    ...(dailyUsedPercent !== undefined ? { dailyUsedPercent } : {}),
    dailyResetsAt,
    totalMessages:
      typeof raw.totals?.messages === 'number' && Number.isFinite(raw.totals.messages)
        ? raw.totals.messages
        : 0,
    totalTokens:
      typeof raw.totals?.tokens === 'number' && Number.isFinite(raw.totals.tokens)
        ? raw.totals.tokens
        : 0,
    windowDays:
      typeof raw.activity?.windowDays === 'number' && Number.isFinite(raw.activity.windowDays)
        ? raw.activity.windowDays
        : days.length,
    activeDays,
    ...(typeof raw.memberSince === 'string' && raw.memberSince.trim()
      ? { memberSince: raw.memberSince.trim() }
      : {}),
    days,
  };
}

/**
 * Build the env vars required to load `app/local/runtime.mjs` headless (zero Electron).
 *
 * Isolation contract (verified against the installed `runtime.mjs`):
 * `FREECODE_HOME` is read exactly once at module load and derives `root`
 * (= `$FREECODE_HOME/desktop`), the credential file (`root/session.json`),
 * `XDG_DATA_HOME` (`$FREECODE_HOME/data`), and — for `desktop` client — the
 * engine config/state roots. Pointing `FREECODE_HOME` at a Kory-owned
 * directory therefore isolates config, data, and `service.json`, but it ALSO
 * points the credential store at an empty directory and the store rejects
 * symlinked credential files, so a private home cannot authenticate without
 * copying the user's `session.json` token (which Koryphaios must never do).
 * The safe isolation is instead: share Desktop's own home/port (see
 * {@link readFreecodeServiceConfig}) and never rewrite either.
 */
export function buildFreecodeRuntimeEnv(
  install: FreecodeInstallation,
  options?: { port?: number },
): Record<string, string> {
  const port = options?.port ?? FREECODE_DESKTOP_DEFAULT_PORT;
  return {
    FREECODE_CLIENT: install.kind === 'desktop' ? 'desktop' : 'terminal',
    FREECODE_ENGINE_BINARY: install.engineBinaryPath,
    FREECODE_RELEASE_VERSION: install.releaseVersion,
    FREECODE_LOCAL_PORT: String(port),
    // `runtime.mjs` derives root/credentials/XDG dirs from FREECODE_HOME at
    // load time; point it at Desktop's own home so auth resolves and no
    // competing home is created. See the isolation note above.
    FREECODE_HOME: dirname(install.authRoot),
    ...(install.bundledToolsPath ? { FREECODE_BUNDLED_TOOL_PATH: install.bundledToolsPath } : {}),
    ...(install.tuiPluginPath ? { FREECODE_TUI_PLUGIN: install.tuiPluginPath } : {}),
    XDG_DATA_HOME: install.xdgDataHome,
  };
}

export interface FreecodeServiceConfig {
  port: number;
  password?: string;
}

/**
 * Read the engine service config (`{port,password}`) Desktop persists next to
 * its `opencode.json`. Read-only: this never writes `service.json`, and the
 * password is only ever used as an HTTP Basic credential for the local engine
 * (never logged, never copied into Koryphaios storage).
 */
export function readFreecodeServiceConfig(install: FreecodeInstallation): FreecodeServiceConfig | null {
  const candidates = [
    join(install.authRoot, 'config', 'opencode', 'service.json'),
    join(install.authRoot, 'state', 'opencode', 'service.json'),
  ];
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { port?: unknown; password?: unknown };
      const port =
        typeof parsed.port === 'number' && Number.isFinite(parsed.port) && parsed.port > 0
          ? parsed.port
          : FREECODE_DESKTOP_DEFAULT_PORT;
      return {
        port,
        ...(typeof parsed.password === 'string' && parsed.password ? { password: parsed.password } : {}),
      };
    } catch {
      // Fall through to the next candidate / default port.
    }
  }
  return null;
}

/**
 * Apply `patch` to `process.env` only for the synchronous module-load window
 * in which `runtime.mjs` snapshots it (it reads `FREECODE_CLIENT`,
 * `FREECODE_HOME`, `FREECODE_LOCAL_PORT`, … at import time), then restore the
 * original values exactly. The runtime module is loaded once and cached, so
 * the restored environment does not affect later turns, and Koryphaios never
 * leaks Freecode's desktop env into its own process.
 */
export function withFreecodeRuntimeEnv<T>(patch: Record<string, string>, load: () => T): T {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(patch)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return load();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Basic-auth credential the OpenCode v2 engine expects: `opencode:<service password>`. */
export function freecodeEngineAuthorization(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`, 'utf8').toString('base64')}`;
}

export interface FreecodeEngineDirectOptions {
  signal?: AbortSignal;
  authorization?: string;
  [key: string]: unknown;
}

/**
 * Call Desktop's already-running engine over HTTP directly, authenticated with
 * the password from `service.json` (the same `Basic opencode:<password>`
 * header `runtime.mjs`'s own `request3` sends). Read-only w.r.t. Desktop
 * state: never writes `service.json`, never restarts the daemon. The password
 * is only placed in the Authorization header — never logged, never echoed in
 * errors.
 */
export async function callFreecodeEngineDirect(
  service: { port: number; password: string },
  method: string,
  path: string,
  body?: unknown,
  options: FreecodeEngineDirectOptions = {},
): Promise<unknown> {
  const authorization = options.authorization ?? freecodeEngineAuthorization(service.password);
  const response = await fetch(`http://127.0.0.1:${service.port}${path}`, {
    method,
    redirect: 'error',
    signal: options.signal ?? AbortSignal.timeout(30_000),
    headers: {
      'Content-Type': 'application/json',
      authorization,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (method === 'DELETE' && (response.status === 204 || response.status === 404)) {
    return undefined;
  }
  if (!response.ok) {
    throw Object.assign(new Error(`Freecode engine ${method} ${path} failed with HTTP ${response.status}`), {
      status: response.status,
    });
  }
  const text = await response.text();
  if (!text.trim()) return undefined;
  return JSON.parse(text) as unknown;
}

/**
 * Probe whether Freecode Desktop's engine is already reachable on `port`.
 * Any HTTP response (even an auth challenge) proves a listener is up; only a
 * connection-level failure counts as "not running". Never throws.
 */
export async function probeFreecodeEngine(port: number, timeoutMs = 1500): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    await fetch(`http://127.0.0.1:${port}/api/session/active`, {
      method: 'GET',
      signal: controller.signal,
      redirect: 'error',
    });
    return true;
  } catch (err) {
    // A fetch TypeError with a cause means nothing answered; an AbortError
    // from our own timer likewise. Any HTTP status would have resolved above.
    providerLog.debug(
      { err: err instanceof Error ? err.message : String(err), port },
      'freecode-desktop: engine probe did not reach a listener',
    );
    return false;
  } finally {
    clearTimeout(timer);
  }
}
