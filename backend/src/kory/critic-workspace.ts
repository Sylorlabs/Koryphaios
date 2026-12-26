import { constants, existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { canonicalizePath, isContainedBy, nullDevicePath } from '../runtime/platform';
import { GitExecutor } from './git-executor';
import { redactSecretsInText } from '../security';

/** The critic copy deliberately ships no .git, so the host captures the
 * producer's uncommitted change set before copying: the diff against HEAD
 * plus the untracked file list, bounded and secret-redacted. */
const REVIEW_DIFF_CAPTURE_LIMIT = 400 * 1024;

export type ReviewChangeSet = { ok: true; patch: string } | { ok: false; reason: string };

export async function captureReviewChangeSet(directory: string): Promise<ReviewChangeSet> {
  try {
    const git = new GitExecutor(directory);
    const base = ['-c', `core.hooksPath=${nullDevicePath()}`, '-c', 'core.fsmonitor=false'];
    const env = { GIT_TERMINAL_PROMPT: '0' };
    const diff = await git.exec([...base, 'diff', 'HEAD', '--no-color'], {
      env,
      maxStdoutBytes: REVIEW_DIFF_CAPTURE_LIMIT,
      maxStderrBytes: 16 * 1024,
    });
    if (!diff.success) {
      const detail = (diff.stderr || diff.stdout || 'git diff failed').trim().split('\n')[0];
      return { ok: false, reason: detail.slice(0, 200) || 'git diff failed' };
    }
    const untracked = await git.exec([...base, 'ls-files', '--others', '--exclude-standard'], {
      env,
      maxStdoutBytes: 64 * 1024,
      maxStderrBytes: 16 * 1024,
    });
    const parts = [diff.stdout.trimEnd()];
    const names = untracked.success ? untracked.stdout.trim() : '';
    if (names) parts.push(`Untracked files:\n${names}`);
    return { ok: true, patch: redactSecretsInText(parts.join('\n\n'), REVIEW_DIFF_CAPTURE_LIMIT) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: reason.slice(0, 200) };
  }
}

/** Written into a copy that had to stop early, so the reviewer knows. */
export const PARTIAL_COPY_NOTE = '.kory-review-partial-copy.md';

export interface CriticWorkspaceOptions {
  /** Stops the copy (user Stop, turn limit). */
  signal?: AbortSignal;
  /** Absolute paths inside the source to copy before anything else. */
  priority?: string[];
  maxFiles?: number;
  maxBytes?: number;
  maxMs?: number;
}

const SKIPPED = new Set(['.git', '.trees', '.koryphaios', '.svelte-kit']);
/** Installed or generated trees: copied last, with whatever budget remains. */
const HEAVY = new Set(['node_modules', 'target', '.venv', 'venv', 'dist', 'build']);
const COPY_BATCH = 64;

/** Paths the review text names that really exist inside the source. */
export function pathsNamedIn(source: string, text: string): string[] {
  const found = new Set<string>();
  for (const token of text.match(/[\w.@~-]*(?:\/[\w.@-]+)+/g) ?? []) {
    const candidate = resolve(source, token.replace(/\.+$/, ''));
    const inside = relative(source, candidate);
    if (!inside || !isContainedBy(source, candidate)) continue;
    if (inside.split(/[\\/]/).some((part) => SKIPPED.has(part))) continue;
    if (existsSync(candidate)) found.add(candidate);
    if (found.size >= 100) break;
  }
  return [...found];
}

/** Independent writable verification copy, including installed dependencies
 * when they fit. Links are dereferenced so a test cannot write through one into
 * the producer's checkout. Never brings Git metadata or Kory control state.
 *
 * The copy is bounded: a project can be hundreds of gigabytes, and an unbounded
 * copy held the finished answer for as long as it ran, ignored Stop and filled
 * the disk. */
export async function createCriticWorkspace(
  source: string,
  options: CriticWorkspaceOptions = {},
): Promise<string> {
  const {
    signal,
    priority = [],
    maxFiles = 100_000,
    maxBytes = 2 * 1024 ** 3,
    maxMs = 60_000,
  } = options;
  const directory = canonicalizePath(await mkdtemp(join(tmpdir(), 'kory-critic-')));
  const deadline = Date.now() + maxMs;
  let files = 0;
  let bytes = 0;
  let partial = false;
  let batch: Array<Promise<void>> = [];
  const copied = new Set<string>();
  const later: string[] = [];

  const exhausted = () => files >= maxFiles || bytes >= maxBytes || Date.now() > deadline;
  const copy = async (path: string, size: number) => {
    const target = join(directory, relative(source, path));
    if (copied.has(target)) return;
    if (bytes + size > maxBytes) {
      partial = true;
      return;
    }
    copied.add(target);
    files += 1;
    bytes += size;
    batch.push(
      mkdir(dirname(target), { recursive: true }).then(() =>
        copyFile(path, target, constants.COPYFILE_FICLONE),
      ),
    );
    if (batch.length >= COPY_BATCH) await Promise.all(batch.splice(0));
  };
  // Breadth first, so a truncated copy still holds the top of every folder.
  const walk = async (roots: string[], deferHeavy: boolean) => {
    const queue = [...roots];
    for (let index = 0; index < queue.length; index++) {
      signal?.throwIfAborted();
      if (exhausted()) {
        partial = true;
        return;
      }
      const path = queue[index]!;
      let info;
      try {
        info = await stat(path);
      } catch {
        continue; // Broken link or a file that vanished.
      }
      if (info.isFile()) {
        await copy(path, info.size);
        continue;
      }
      if (!info.isDirectory()) continue;
      // A link back to one of its own parents would recurse forever.
      if (path !== source && (await lstat(path)).isSymbolicLink()) {
        const real = canonicalizePath(path);
        const parent = canonicalizePath(dirname(path));
        if (isContainedBy(real, parent)) continue;
      }
      await mkdir(join(directory, relative(source, path)), { recursive: true });
      for (const name of await readdir(path)) {
        if (SKIPPED.has(name)) continue;
        if (deferHeavy && HEAVY.has(name)) later.push(join(path, name));
        else queue.push(join(path, name));
      }
    }
  };

  try {
    await walk(priority, false);
    await walk([source], true);
    await walk(later, false);
    await Promise.all(batch.splice(0));
    if (partial) {
      await writeFile(
        join(directory, PARTIAL_COPY_NOTE),
        `This verification copy is PARTIAL: the project is too large to copy whole (${files} files copied). A file missing here is not evidence that it is missing from the project, and a check that fails on a missing file proves nothing.\n`,
      );
    }
    return directory;
  } catch (error) {
    await Promise.allSettled(batch);
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
