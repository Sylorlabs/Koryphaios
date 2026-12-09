#!/usr/bin/env bun
/**
 * Cross-platform desktop build orchestrator.
 *
 * Replaces the old `cd desktop && bun run build` (which used shell-specific
 * `cd` and didn't prepare the embedded backend payload or handle the updater
 * signing key). This script:
 *
 *   1. Writes the compat hash (frontend + backend + desktop pin together).
 *   2. Builds the embedded backend payload for the host target.
 *   3. Patches `tauri.conf.json` to disable `createUpdaterArtifacts` when
 *      `TAURI_SIGNING_PRIVATE_KEY` is not set, so local builds don't fail.
 *      The original config is restored after the build.
 *   4. Runs `tauri build` (which triggers beforeBuildCommand to build the
 *      frontend).
 *
 * Works on macOS, Windows, and Linux without bash.
 */

import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const PROJECT_ROOT = join(import.meta.dir, '..');
const DESKTOP_DIR = join(PROJECT_ROOT, 'desktop');
const TAURI_CONF = join(DESKTOP_DIR, 'src-tauri', 'tauri.conf.json');
const TAURI_CONFIG = JSON.parse(readFileSync(TAURI_CONF, 'utf8')) as {
  productName?: string;
  version?: string;
  bundle?: {
    targets?: string | string[];
  };
};
const TAURI_METADATA = TAURI_CONFIG;
const APPIMAGE_APPDIR = join(
  DESKTOP_DIR,
  'src-tauri',
  'target',
  'release',
  'bundle',
  'appimage',
  'Koryphaios.AppDir',
);
const RELEASE_BUNDLE_DIR = join(DESKTOP_DIR, 'src-tauri', 'target', 'release', 'bundle');
const APPIMAGE_DEB_DIR = join(RELEASE_BUNDLE_DIR, 'appimage_deb');
const DEB_STAGING_DIR = join(RELEASE_BUNDLE_DIR, 'deb');
const APPIMAGE_OUTPUT_ARCH = process.arch === 'arm64' ? 'arm64' : 'amd64';
const APPIMAGE_RUNTIME_ARCH = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
const APPIMAGE_FALLBACK_OUTPUT = join(
  RELEASE_BUNDLE_DIR,
  'appimage',
  `${TAURI_METADATA.productName ?? 'Koryphaios'}_${TAURI_METADATA.version ?? '0.0.0'}_${APPIMAGE_OUTPUT_ARCH}.AppImage`,
);
const DEFAULT_APPIMAGE_BUILD_TIMEOUT_MS = 180_000;

const SPAWN_SHELL = process.platform === 'win32';

function run(
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  } = { cwd: PROJECT_ROOT },
): number {
  console.log(`\n[build-desktop] ${cmd} ${args.join(' ')}`);
  const timeoutMs = opts.timeoutMs;
  const boundedOnLinux = process.platform === 'linux' && timeoutMs !== undefined;
  const executable = boundedOnLinux ? 'timeout' : cmd;
  const executableArgs = boundedOnLinux
    ? [
        '--foreground',
        '--kill-after=10s',
        `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`,
        cmd,
        ...args,
      ]
    : args;
  const result = spawnSync(executable, executableArgs, {
    cwd: opts.cwd,
    stdio: 'inherit',
    shell: SPAWN_SHELL,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
  });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited with code ${result.status}`);
  }
  return result.status ?? 0;
}

/** Whether the current Tauri invocation is expected to produce an AppImage.
 * The default configuration targets all Linux bundle formats, while an
 * explicit --bundles list narrows the requested outputs. */
export function buildRequestsAppImage(
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'linux') return false;
  const explicit = args.find((arg) => arg === '--bundles' || arg.startsWith('--bundles='));
  if (explicit) {
    const value = explicit.startsWith('--bundles=')
      ? explicit.slice('--bundles='.length)
      : (args[args.indexOf(explicit) + 1] ?? '');
    return value
      .split(/[\s,]+/)
      .map((entry) => entry.trim().toLowerCase())
      .includes('appimage');
  }
  const targets = TAURI_CONFIG.bundle?.targets;
  return targets === 'all' || (Array.isArray(targets) && targets.includes('appimage'));
}

/** Local macOS builds bake the custom Finder icon into the artifacts; CI and
 * distributed builds must not (strict codesign rejects bundle-root xattrs and
 * `Icon\r`), and rely on the app's launch-time apply instead. */
export function shouldBakeBundleIcon(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return platform === 'darwin' && !env.CI;
}

/** The `bundle/` directory `tauri build <args>` writes into. */
export function tauriBundleDir(args: readonly string[]): string {
  let target: string | undefined;
  args.forEach((arg, index) => {
    if (arg === '--target' || arg === '-t') target = args[index + 1];
    else if (arg.startsWith('--target=')) target = arg.slice('--target='.length);
  });
  const profile = args.includes('--debug') || args.includes('-d') ? 'debug' : 'release';
  const targetDir = join(DESKTOP_DIR, 'src-tauri', 'target');
  return target ? join(targetDir, target, profile, 'bundle') : join(targetDir, profile, 'bundle');
}

/** The built `.app` and `.dmg` artifacts in a bundle directory. */
export function macosBundleArtifacts(bundleDir: string): string[] {
  const appDir = join(bundleDir, 'macos');
  const dmgDir = join(bundleDir, 'dmg');
  const apps = existsSync(appDir)
    ? readdirSync(appDir)
        .filter((name) => name.endsWith('.app'))
        .map((name) => join(appDir, name))
    : [];
  const dmgs = existsSync(dmgDir)
    ? readdirSync(dmgDir)
        .filter((name) => name.endsWith('.dmg'))
        .map((name) => join(dmgDir, name))
    : [];
  return [...apps, ...dmgs];
}

function patchTauriConfig(disableUpdater: boolean): string {
  const original = readFileSync(TAURI_CONF, 'utf-8');
  if (!disableUpdater) return original;

  const config = JSON.parse(original);
  if (config.bundle?.createUpdaterArtifacts === true) {
    config.bundle.createUpdaterArtifacts = false;
    const patched = JSON.stringify(config, null, 2) + '\n';
    writeFileSync(TAURI_CONF, patched);
    console.log(
      '[build-desktop] Temporarily disabled createUpdaterArtifacts (no TAURI_SIGNING_PRIVATE_KEY set)',
    );
  }
  return original;
}

/**
 * AppImage's plugin downloads the type-2 runtime when it is not already
 * available. Offline/native build hosts cannot satisfy that request, even
 * though linuxdeploy has finished the AppDir successfully. The cached
 * appimagetool itself is a type-2 AppImage, so its ELF prefix is a valid
 * runtime. Use it only as a local fallback after Tauri has produced a fully
 * validated AppDir; CI with network access continues using the normal plugin.
 */
function buildAppImageFromValidatedAppDir(): boolean {
  if (process.platform !== 'linux' || !existsSync(APPIMAGE_APPDIR)) return false;

  const backendDir = join(APPIMAGE_APPDIR, 'usr', 'lib', 'Koryphaios', 'backend');
  if (!existsSync(backendDir)) return false;
  const backendTriple =
    process.arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
  const backendResources = readdirSync(backendDir).filter((name) =>
    new RegExp(`^koryphaios-backend-${backendTriple.replaceAll('-', '\\-')}(?:\\.gz)?$`).test(name),
  );
  if (backendResources.length !== 1 || !backendResources[0]?.endsWith('.gz')) {
    throw new Error(
      `Refusing AppImage fallback: expected exactly one opaque Linux backend resource, found ${backendResources.join(', ') || 'none'}`,
    );
  }

  const cachedToolCandidates = [
    process.env.APPIMAGE_TOOL,
    join(
      process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'),
      'tauri',
      'appimagetool-x86_64.AppImage',
    ),
  ].filter((candidate): candidate is string => Boolean(candidate));
  const cachedTool = cachedToolCandidates.find((candidate) => existsSync(candidate));
  if (!cachedTool) return false;

  const offsetResult = spawnSync(cachedTool, ['--appimage-offset'], {
    env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1' },
    encoding: 'utf8',
  });
  const offset = Number.parseInt(String(offsetResult.stdout ?? '').trim(), 10);
  const toolBytes = readFileSync(cachedTool);
  if (!Number.isSafeInteger(offset) || offset <= 0 || offset >= toolBytes.length) {
    throw new Error(`Refusing AppImage fallback: invalid cached runtime offset (${offset})`);
  }

  const runtimeDir = mkdtempSync('/tmp/kory-appimage-runtime-');
  const runtimePath = join(runtimeDir, 'runtime-x86_64');
  try {
    writeFileSync(runtimePath, toolBytes.subarray(0, offset), { mode: 0o755 });
    chmodSync(runtimePath, 0o755);

    const result = spawnSync(cachedTool, [APPIMAGE_APPDIR, '--runtime-file', runtimePath], {
      cwd: join(RELEASE_BUNDLE_DIR, 'appimage'),
      env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1' },
      stdio: 'inherit',
    });
    if (result.status !== 0) return false;

    const generated = join(
      join(RELEASE_BUNDLE_DIR, 'appimage'),
      `${TAURI_METADATA.productName ?? 'Koryphaios'}-${APPIMAGE_RUNTIME_ARCH}.AppImage`,
    );
    if (!existsSync(generated)) {
      throw new Error(`AppImage fallback completed without producing ${basename(generated)}`);
    }
    if (existsSync(APPIMAGE_FALLBACK_OUTPUT)) unlinkSync(APPIMAGE_FALLBACK_OUTPUT);
    renameSync(generated, APPIMAGE_FALLBACK_OUTPUT);
    console.log(
      `[build-desktop] Offline AppImage fallback produced ${basename(APPIMAGE_FALLBACK_OUTPUT)}`,
    );
    return true;
  } finally {
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/** A self-signed certificate in the builder's keychain, if they made one. */
const LOCAL_SIGNING_IDENTITY = 'Koryphaios Local Signing';

/**
 * macOS ties permissions (microphone and so on) to the app's signature. An ad-hoc
 * signature changes with every build, so each local update silently lost them.
 * A certificate keeps the signature's requirement the same across builds.
 */
function localSigningEnv(): Record<string, string> {
  if (process.platform !== 'darwin' || process.env.APPLE_SIGNING_IDENTITY) return {};
  const found = spawnSync('security', ['find-identity', '-p', 'codesigning'], {
    encoding: 'utf8',
  });
  if (!found.stdout?.includes(`"${LOCAL_SIGNING_IDENTITY}"`)) {
    console.warn(
      "[build-desktop] Signing ad hoc: macOS will forget this app's permissions on the next update.",
    );
    return {};
  }
  console.log(`[build-desktop] Signing with "${LOCAL_SIGNING_IDENTITY}"`);
  return { APPLE_SIGNING_IDENTITY: LOCAL_SIGNING_IDENTITY };
}

function main() {
  const hasSigningKey = !!process.env.TAURI_SIGNING_PRIVATE_KEY;

  // 1. Write compat hash
  console.log('[build-desktop] Writing compat hash...');
  // A packaged artifact is only certifiable when every source input comes
  // from one committed checkout. The hash script fails closed on any dirty
  // or untracked source instead of stamping an old HEAD into a new binary.
  // KORY_BUILD_ALLOW_DIRTY=1 is the explicit operator opt-out for local-only
  // builds: the hash stays content-based, so all three consumers still pin
  // together — the artifact simply is not attributable to a commit.
  const allowDirty = process.env.KORY_BUILD_ALLOW_DIRTY === '1';
  if (allowDirty) {
    console.warn(
      '[build-desktop] KORY_BUILD_ALLOW_DIRTY=1: building a local-only artifact from a dirty checkout.',
    );
  }
  run(
    'bun',
    allowDirty
      ? ['run', 'scripts/write-compat-hash.ts']
      : ['run', 'scripts/write-compat-hash.ts', '--release'],
  );

  // 2. Build embedded backend payload for the host target
  console.log('[build-desktop] Building embedded backend payload...');
  run('bun', ['run', 'scripts/build-embedded-backend.ts']);

  // 3. Patch tauri.conf.json if no signing key
  const originalConfig = patchTauriConfig(!hasSigningKey);

  try {
    // Tauri reuses an existing AppDir. Remove only that generated staging
    // directory so a prior raw backend resource cannot be copied alongside
    // the current opaque `.gz` payload and re-trigger linuxdeploy's ELF pass.
    if (process.platform === 'linux') {
      rmSync(APPIMAGE_APPDIR, { recursive: true, force: true });
      // The AppImage bundler derives its AppDir from these generated Debian
      // staging trees. Clear both so a prior raw Linux backend cannot be
      // reintroduced beside the current opaque `.gz` resource.
      rmSync(APPIMAGE_DEB_DIR, { recursive: true, force: true });
      rmSync(DEB_STAGING_DIR, { recursive: true, force: true });
    }

    // 4. Run tauri build (beforeBuildCommand builds the frontend)
    console.log('[build-desktop] Running tauri build...');
    const tauriArgs = ['run', 'tauri', 'build'];

    // Forward extra args (e.g., --target) to tauri
    const extraArgs = process.argv.slice(2);
    if (extraArgs.length > 0) {
      tauriArgs.push(...extraArgs);
    }

    try {
      const configuredTimeout = Number.parseInt(
        process.env.KORY_APPIMAGE_BUILD_TIMEOUT_MS ?? '',
        10,
      );
      const timeoutMs =
        Number.isSafeInteger(configuredTimeout) && configuredTimeout > 0
          ? configuredTimeout
          : DEFAULT_APPIMAGE_BUILD_TIMEOUT_MS;
      // This script already wrote the compat hash and built the host payload
      // itself; the before-build hook must not rebuild (or reject) it.
      run('bun', tauriArgs, {
        cwd: DESKTOP_DIR,
        timeoutMs,
        env: { KORY_EMBEDDED_BACKEND: 'prebuilt', ...localSigningEnv() },
      });
    } catch (error) {
      const requestedAppImage = buildRequestsAppImage(tauriArgs);
      // Never bypass a signed build: the fallback intentionally produces only
      // the unsigned local artifact used when updater signing is disabled.
      if (hasSigningKey || !requestedAppImage || !buildAppImageFromValidatedAppDir()) {
        throw error;
      }
      console.warn(
        '[build-desktop] Tauri AppImage plugin failed after AppDir creation; used the validated offline runtime fallback.',
      );
    }
  } finally {
    // Restore original config if it was patched
    if (!hasSigningKey && readFileSync(TAURI_CONF, 'utf-8') !== originalConfig) {
      writeFileSync(TAURI_CONF, originalConfig);
      console.log('[build-desktop] Restored original tauri.conf.json');
    }
  }

  // 5. Bake the bare-hexagon custom icon into local macOS artifacts so neither
  //    the .app nor the app copied out of the .dmg shows macOS 26's gray
  //    platter before its first launch.
  if (shouldBakeBundleIcon()) {
    const artifacts = macosBundleArtifacts(tauriBundleDir(process.argv.slice(2)));
    if (artifacts.length > 0) {
      console.log('[build-desktop] Baking the custom app icon into local artifacts...');
      run('bun', ['run', 'desktop/scripts/apply-bundle-icon.ts', ...artifacts]);
    }
  }

  console.log('\n[build-desktop] Build complete!');
}

if (import.meta.main) main();
