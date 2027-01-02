/**
 * Host OS branching for the backend.
 *
 * This is the only module allowed to ask "which OS is this?" on the server.
 * Everything that differs between Linux, macOS and Windows routes through a
 * helper here, so the differences are enumerated once and the OS-specific
 * knowledge stays in one readable place instead of being re-implemented in a
 * dozen call sites that can silently drift apart.
 *
 * Every helper reads `process.platform` at call time rather than caching it at
 * module load: tests stub the platform to exercise a foreign OS branch, and a
 * cached constant would pin them to whatever host they happen to run on.
 */

import {
  linuxDistroIconId,
  type ComputeOsFamily,
  type OsIconId,
} from '@koryphaios/shared/src/compute-nodes';
import { constants, accessSync, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
  win32,
} from 'node:path';
import { spawnSync } from 'node:child_process';

/** Detached provider transports own their descendants, including MCP children. */
export function providerProcessGroupOptions(): { detached: boolean; shell: boolean } {
  return { detached: isUnix(), shell: isWindows() };
}

export function terminateProviderProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (isWindows()) {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { timeout: 5_000, stdio: 'ignore' });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    /* Process group already exited. */
  }
}

/** The three OSes Koryphaios supports, narrowed from `NodeJS.Platform`. */
export type HostOS = 'darwin' | 'linux' | 'win32';

export const SUPPORTED_HOSTS: readonly HostOS[] = ['darwin', 'linux', 'win32'];

export function hostOS(): NodeJS.Platform {
  return process.platform;
}

type HostOsProbe = {
  family: ComputeOsFamily;
  name: string;
  icon_id: OsIconId;
};

function readLinuxOsRelease(readFile: (path: string) => string): Record<string, string> {
  for (const path of ['/etc/os-release', '/usr/lib/os-release']) {
    try {
      const fields: Record<string, string> = Object.create(null);
      for (const line of readFile(path).split(/\r?\n/)) {
        const match = /^\s*(ID|NAME|PRETTY_NAME)\s*=\s*(.*?)\s*$/.exec(line);
        if (!match) continue;
        let value = match[2];
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }
        fields[match[1]] = value;
      }
      return fields;
    } catch {
      // Use the vendor file only when the administrator's file cannot be read.
    }
  }
  return {};
}

// Pairing only needs the platform name. The compute manifest also shows
// the macOS product version when it is available.
export function probeHostIdentity({
  platform = hostOS(),
  readFile = (path: string) => readFileSync(path, 'utf8'),
  includeVersion = false,
}: {
  platform?: NodeJS.Platform;
  readFile?: (path: string) => string;
  includeVersion?: boolean;
} = {}): HostOsProbe {
  switch (platform) {
    case 'linux': {
      const release = readLinuxOsRelease(readFile);
      return {
        family: 'linux',
        name: (release.PRETTY_NAME || release.NAME || 'Linux').slice(0, 120),
        icon_id: linuxDistroIconId(release.ID ?? ''),
      };
    }
    case 'darwin': {
      const info: HostOsProbe = { family: 'macos', name: 'macOS', icon_id: 'macos' };
      if (includeVersion) {
        const result = spawnSync('/usr/bin/sw_vers', ['-productVersion'], {
          encoding: 'utf-8',
          timeout: 3000,
        });
        if (result.status === 0 && result.stdout?.trim()) info.name += ' ' + result.stdout.trim();
      }
      return info;
    }
    case 'win32':
      return { family: 'windows', name: 'Windows', icon_id: 'windows11' };
    default:
      return { family: 'unknown', name: 'Unknown OS', icon_id: 'server' };
  }
}

export function isMac(): boolean {
  return process.platform === 'darwin';
}

export function isLinux(): boolean {
  return process.platform === 'linux';
}

export function isWindows(): boolean {
  return process.platform === 'win32';
}

export function isUnix(): boolean {
  return !isWindows();
}

/**
 * The ACP registry's distribution key for this host's OS and architecture.
 *
 * Registry binary entries are keyed like `darwin-aarch64`, `linux-x86_64` and
 * `windows-x86_64`. Keeping the translation here means no other module has to
 * spell out OS checks or Node's architecture names.
 */
export function acpRegistryPlatformKey(): string | undefined {
  const arch = process.arch;
  if (isMac()) {
    if (arch === 'arm64') return 'darwin-aarch64';
    if (arch === 'x64') return 'darwin-x86_64';
  } else if (isLinux()) {
    if (arch === 'arm64') return 'linux-aarch64';
    if (arch === 'x64') return 'linux-x86_64';
  } else if (isWindows()) {
    if (arch === 'arm64') return 'windows-aarch64';
    if (arch === 'x64') return 'windows-x86_64';
  }
  return undefined;
}

/**
 * True when the host reports POSIX ownership and mode bits.
 *
 * Windows has neither `uid` nor `mode`, so every permission-hardening check
 * keyed on them is skipped there rather than failing closed on a value the OS
 * never sets.
 */
export function hasPosixPermissionBits(): boolean {
  return !isWindows();
}

/**
 * Suffixes a PATH lookup must try for a bare command name.
 *
 * Windows resolves `git` to `git.exe`/`git.cmd`, so a lookup that only tries the
 * literal name silently fails there while working everywhere else.
 */
export function executableSuffixes(): readonly string[] {
  return isWindows() ? ['', '.exe', '.cmd', '.bat'] : [''];
}

/** True when a command string is already a path rather than a bare name. */
export function looksLikePath(command: string): boolean {
  if (command.includes('/')) return true;
  return isWindows() && command.includes('\\');
}

/** A selected host folder must not depend on the backend's drive or cwd.
 * Windows isAbsolute accepts a single-root drive-relative spelling as absolute;
 * require a qualified drive or UNC root instead. This is lexical validation,
 * not proof the directory exists. The caller still resolves the actual folder.
 */
export function isFullyQualifiedHostPath(value: string, platform = hostOS()): boolean {
  if (!value || value.includes('\0')) return false;
  if (platform === 'win32') return win32.isAbsolute(value) && win32.parse(value).root.length > 1;
  return (platform === 'darwin' || platform === 'linux') && posix.isAbsolute(value);
}

/**
 * The interactive shell a user terminal starts.
 *
 * Unix: the account's login shell (`$SHELL`, else the platform default), started
 * as a login shell so the user's profile loads exactly as in their own terminal.
 * Windows: PowerShell when it is on PATH, otherwise `cmd.exe`, both hosted
 * through ConPTY by the PTY layer.
 */
export function interactiveShell(): { command: string; args: string[] } {
  if (isWindows()) {
    const pwsh = findOnPath('pwsh') ?? findOnPath('powershell');
    if (pwsh) return { command: pwsh, args: ['-NoLogo'] };
    return { command: process.env.COMSPEC?.trim() || 'cmd.exe', args: [] };
  }
  let accountShell = '';
  try {
    accountShell = userInfo().shell?.trim() ?? '';
  } catch {
    accountShell = '';
  }
  const configured = process.env.SHELL?.trim() || accountShell;
  return { command: configured || (isMac() ? '/bin/zsh' : '/bin/bash'), args: ['-l'] };
}

/**
 * Locate an executable on PATH without spawning a process.
 *
 * Probing the filesystem beats `which`/`where` because it works for stubbed
 * PATHs and costs no subprocess.
 */
export function findOnPath(
  bin: string,
  pathEnv: string | undefined = process.env.PATH,
): string | null {
  if (!bin || !pathEnv) return null;
  const suffixes = executableSuffixes();
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const full = join(dir, bin + suffix);
      try {
        if (existsSync(full)) return full;
      } catch {
        /* unreadable PATH entry — keep looking */
      }
    }
  }
  return null;
}

/**
 * Locate an executable on PATH, requiring the execute permission.
 *
 * Distinct from `findOnPath` on purpose: a PATH entry that exists but cannot be
 * executed is not a usable sandbox engine, and silently accepting one would
 * report confinement the host cannot actually enforce.
 */
export function findExecutableOnPath(
  bin: string,
  pathEnv: string | undefined = process.env.PATH,
): string | null {
  if (!bin || !pathEnv) return null;
  const suffixes = executableSuffixes();
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const full = join(dir, bin + suffix);
      try {
        accessSync(full, constants.X_OK);
        return full;
      } catch {
        /* keep searching — an existing but non-executable file is not an engine */
      }
    }
  }
  return null;
}

/**
 * Find a matching compiler/runtime JDK pair. macOS's /usr/bin/java and
 * /usr/bin/javac can be executable launcher stubs even when a usable Homebrew
 * JDK is installed, so prefer explicit JAVA_HOME or the installed JDK keg.
 * The caller still must compile and execute a real probe before claiming
 * readiness: discovering two executable files is never qualification proof.
 */
export function javaToolchainExecutables(): { javac: string; java: string } | null {
  const configuredHomes = [process.env.KORY_SKILL_EVAL_JAVA_HOME, process.env.JAVA_HOME].filter(
    (home): home is string => Boolean(home),
  );
  const platformDirs = isMac()
    ? ['/opt/homebrew/opt/openjdk/bin', '/usr/local/opt/openjdk/bin']
    : [];
  const candidates = [
    ...configuredHomes.map((home) => join(home, 'bin')),
    ...platformDirs,
    ...(process.env.PATH ?? '').split(delimiter),
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    for (const suffix of executableSuffixes()) {
      const javac = join(dir, `javac${suffix}`);
      const java = join(dir, `java${suffix}`);
      try {
        accessSync(javac, constants.X_OK);
        accessSync(java, constants.X_OK);
        return { javac, java };
      } catch {
        /* candidate missing one executable */
      }
    }
  }
  return null;
}

/** Homebrew's default openssl may be 4.x while a separate usable 3.x keg exists. */
export function openssl3ExecutableCandidates(): readonly string[] {
  // An explicit evaluator selection is authoritative. Never silently fall
  // through to a different installation when that selection is unusable.
  if (process.env.KORY_EVAL_OPENSSL3) return [process.env.KORY_EVAL_OPENSSL3];
  return [
    ...(isMac()
      ? ['/opt/homebrew/opt/openssl@3/bin/openssl', '/usr/local/opt/openssl@3/bin/openssl']
      : []),
    'openssl',
  ];
}

/**
 * True when `target` is `root` itself or lives underneath it.
 *
 * The separator differs by OS: a Windows `relative()` result that escapes the
 * root starts with `..\`, a POSIX one with `../`. Comparing against only one of
 * them is how a traversal check ends up rejecting or accepting the wrong thing.
 *
 * Containment is inclusive: the root itself is inside it, because a caller
 * scoped to a workspace must be able to act on that workspace's own directory.
 */
/**
 * Literal containment: is `target` inside `root` by path spelling alone?
 * This does NOT follow symlinks, so a symlink inside the root pointing
 * outside still reads as contained. That is the right answer wherever the
 * caller separately polices symlink crossings (snapshot-manager walks the
 * ancestors itself) or needs the spelling preserved. Where the question is
 * "where does this path actually land", use {@link isCanonicallyContainedBy}.
 */
export function isContainedBy(root: string, target: string): boolean {
  const relation = relative(root, target);
  if (relation === '') return true;
  if (isAbsolute(relation)) return false;
  if (relation === '..') return false;
  const parentPrefix = isWindows() ? '..\\' : '../';
  if (isWindows()) return !relation.toLowerCase().startsWith(parentPrefix.toLowerCase());
  return !relation.startsWith(parentPrefix);
}

/**
 * Resolve the nearest healthy existing ancestor with the native OS path
 * resolver, then append genuinely missing path components. Do not treat a
 * dangling link, denied access, non-directory component, or other resolution
 * error as a missing component: callers must be able to deny uncertain paths.
 */
export function canonicalizeExistingAncestor(target: string): string {
  let cursor = resolve(target);
  const missing: string[] = [];
  for (;;) {
    try {
      lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      missing.unshift(basename(cursor));
      cursor = parent;
      continue;
    }
    // If the object exists but cannot be resolved (for example a dangling
    // link), propagate the error instead of silently appending its spelling.
    const canonical = canonicalizePath(cursor);
    if (missing.length > 0 && !lstatSync(canonical).isDirectory()) {
      throw new Error('Cannot resolve missing components beneath a non-directory');
    }
    return resolve(canonical, ...missing);
  }
}

/**
 * Canonical containment answers where a path lands. Missing descendants and
 * roots share the native spelling of their existing ancestors; a relative
 * target is interpreted under the requested root. A successfully resolved
 * outside target must never be re-expressed under a literal root alias.
 *
 * Native realpath resolves platform aliases. On Windows, do not infer
 * canonical object identity from case-folding alone: case-sensitive
 * directories exist. Require an exact canonical component prefix, and keep
 * ambiguous spellings denied pending native handle/file-ID validation.
 */
export function isCanonicallyContainedBy(root: string, target: string): boolean {
  try {
    const canonicalRoot = canonicalizeExistingAncestor(root);
    const canonicalTarget = canonicalizeExistingAncestor(resolve(root, target));
    return isResolvedPathContainedBy(canonicalRoot, canonicalTarget);
  } catch {
    return false;
  }
}

/**
 * Compare absolute paths that have already been resolved by the native path
 * resolver. This is the same strict comparison as isCanonicallyContainedBy,
 * for callers that have already resolved and validated their paths. Do not
 * call it with raw or unverified path input.
 */
export function isResolvedPathContainedBy(canonicalRoot: string, canonicalTarget: string): boolean {
  if (!isAbsolute(canonicalRoot) || !isAbsolute(canonicalTarget)) return false;
  if (!isWindows()) return isContainedBy(canonicalRoot, canonicalTarget);
  const prefix = canonicalRoot.endsWith(sep) ? canonicalRoot : canonicalRoot + sep;
  return canonicalTarget === canonicalRoot || canonicalTarget.startsWith(prefix);
}

/**
 * Canonicalise a path the way the OS itself resolves it.
 *
 * `realpathSync.native` is required on Windows: the JS implementation mishandles
 * junctions and drive-letter casing there, which would let a containment check
 * disagree with what the kernel actually opens. macOS also rewrites `/var` to
 * `/private/var`, so callers must compare canonical paths on every platform —
 * Seatbelt rule matching and sandbox binds both depend on it.
 */
export function canonicalizePath(target: string): string {
  return isWindows() ? (realpathSync.native ?? realpathSync)(target) : realpathSync(target);
}

/**
 * Translate a Windows path into the form a WSL distribution sees.
 *
 * Windows has no kernel sandbox Koryphaios can bind directly, so confinement on
 * that host runs through WSL and bubblewrap. That only works if every grant and
 * the working directory are translated the same way: `C:\work\app` is
 * `/mnt/c/work/app` inside the distribution, and a path that cannot be
 * translated must return null so the caller refuses instead of binding the
 * wrong directory.
 *
 * UNC and device paths (`\\?\`, `\\wsl$\`) are deliberately not translated: the
 * distribution does not see them at the same location, and guessing would put a
 * grant somewhere the user never approved.
 */
export function windowsPathToWsl(target: string): string | null {
  const drive = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(target);
  if (drive) {
    const rest = (drive[2] ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    return `/mnt/${drive[1].toLowerCase()}${rest ? `/${rest}` : ''}`;
  }
  if (target.startsWith('\\') || target.startsWith('/')) return null;
  return null;
}

/**
 * The link type to use when staging a directory.
 *
 * `symlinkSync`'s `dir` type is refused for privileged callers on Windows, so
 * staging code there has to ask for a `junction` — which is also the only kind
 * the OS resolves without a privilege the backend does not have.
 */
export function directoryLinkType(): 'junction' | 'dir' {
  return isWindows() ? 'junction' : 'dir';
}

/**
 * The OS null device: `/dev/null` on Unix, `NUL` on Windows.
 *
 * Pointing a tool at the null device (e.g. git's `core.hooksPath`) only works
 * with the spelling the host OS recognises; `/dev/null` is not a path a native
 * `git.exe` resolves.
 */
export function nullDevicePath(): string {
  return isWindows() ? 'NUL' : '/dev/null';
}

/** The subset of `fs.Stats` these checks read, so tests can pass a literal. */
export interface PosixMetadata {
  uid: number;
  nlink: number;
  mode: number;
}

/**
 * True when the entry belongs to a different user than this process.
 *
 * Staging code writes credentials, bridges and CLI configs under an app-owned
 * root; an entry owned by anyone else means something replaced it. Hosts with
 * no `uid` (Windows) and hosts where `getuid` is unavailable can never report an
 * unexpected owner, so the check is vacuously false there rather than failing
 * closed on a value the OS never sets.
 */
export function hasUnexpectedOwner(metadata: PosixMetadata, uid = process.getuid?.()): boolean {
  if (!hasPosixPermissionBits() || uid === undefined) return false;
  return metadata.uid !== uid;
}

/** True when the entry has hard links, so a write through one name mutates another. */
export function hasHardLinks(metadata: PosixMetadata): boolean {
  if (!hasPosixPermissionBits()) return false;
  return metadata.nlink > 1;
}

/** True when the entry's permission bits are not exactly `expected`. */
export function hasUnexpectedMode(metadata: PosixMetadata, expected: number): boolean {
  if (!hasPosixPermissionBits()) return false;
  return (metadata.mode & 0o777) !== expected;
}
