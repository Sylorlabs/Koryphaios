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

import { constants, accessSync, existsSync, realpathSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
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
  const configured = process.env.SHELL?.trim();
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
  // Windows compares case-insensitively: C:\Users\RUNNER~1 and
  // C:\Users\runneradmin are the same directory, and relative() spells
  // the difference as an escape unless the host separator/case agree.
  const relation = relative(root, target);
  if (relation === '') return true;
  if (isAbsolute(relation)) return false;
  if (relation === '..') return false;
  const parentPrefix = isWindows() ? '..\\' : '../';
  return !relation.startsWith(parentPrefix);
}

/**
 * Canonical containment: is `target` inside `root` once both spellings are
 * resolved the way the OS resolves them? This is the one comparison that
 * must agree with the kernel on every spelling the OS hands out - Windows
 * 8.3 short names (RUNNER~1 vs runneradmin), macOS /var vs /private/var,
 * symlinked tmpdirs - so security gates that compare a *resolved* path
 * against a root spelled some other way go through here instead of
 * re-deriving it from {@link isContainedBy}.
 *
 * A target that does not exist yet is re-expressed under the canonical
 * root spelling (through the root's own literal relative path), so a
 * not-yet-created child still compares in one spelling. A target that
 * genuinely escapes (a `..` climb past the root, or a sibling tree) is
 * untouched by that re-expression and still reads as outside.
 *
 * Note this follows symlinks in both arguments, so it answers "lands
 * inside" - it cannot detect a symlink crossing. Callers that must reject
 * crossings themselves keep using {@link isContainedBy} plus their own
 * ancestor walk.
 */
/** Canonicalize the nearest existing ancestor of target and re-append the
 *  missing tail. When neither side of a containment check exists yet, both
 *  spellings must still be put into the OS own spelling or 8.3-vs-long
 *  prefix differences read as escapes. */
export function canonicalizeExistingAncestor(target: string): string {
  const missing: string[] = [];
  let cursor = resolve(target);
  for (;;) {
    try {
      return resolve(canonicalizePath(cursor), ...missing);
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return resolve(target);
      missing.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

export function isCanonicallyContainedBy(root: string, target: string): boolean {
  let canonicalRoot = root;
  let canonicalTarget = target;
  try {
    canonicalRoot = canonicalizePath(root);
  } catch {
    /* root may not exist yet; fall back to the literal path */
  }
  try {
    canonicalTarget = canonicalizePath(target);
  } catch {
    /* Target does not exist yet: canonicalize its nearest existing ancestor
       and re-append the missing tail, so an 8.3/long spelling difference on
       the existing prefix cannot make a not-yet-created child read as
       escaping. If that still reads outside (the root itself may not exist
       yet), fall back to the literal re-expression under the canonical root
       when that spelling lands inside. */
    if (!isAbsolute(target)) {
      canonicalTarget = resolve(canonicalRoot, target);
    } else {
      canonicalTarget = canonicalizeExistingAncestor(canonicalTarget);
      if (!isContainedBy(canonicalRoot, canonicalTarget)) {
        const reExpressed = join(canonicalRoot, relative(root, resolve(target)));
        const rel = relative(canonicalRoot, reExpressed);
        const parentPrefix = isWindows() ? '..' + String.fromCharCode(92) : '../';
        const escapes =
          isAbsolute(rel) ||
          rel === '..' ||
          (isWindows()
            ? rel.toLowerCase().startsWith(parentPrefix.toLowerCase())
            : rel.startsWith(parentPrefix));
        if (!escapes) canonicalTarget = reExpressed;
      }
    }
  }
  return isContainedBy(canonicalRoot, canonicalTarget);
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
