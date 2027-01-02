import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, parse } from 'node:path';
import { canonicalizePath, findExecutableOnPath, isContainedBy } from '../runtime/platform';
import { laneRun } from '../runtime/lanes';
import { getSafeSubprocessEnv } from '../runtime/safe-env';

// Recognition controls contention only. Sharing requires two explicit opt-ins,
// a narrow allowlist and an exact host-owned execution identity.
const HEAVY =
  /\b(?:(?:bun|npm|pnpm|yarn|npx|bunx|deno|cargo|go|dotnet|docker|podman|swift|flutter|vite|next|turbo|nx|ng|tauri|gradle|gradlew|cmake|mvn|mvnw)\b[^;&|\n]*?\b(?:build|rebuild|compile|assemble|package|bundle|publish)\b|make|gmake|ninja|xcodebuild|msbuild|webpack|rustc|tsc\s+(?:-b|--build)|build-desktop\.[jt]s)\b/i;
const SHAREABLE =
  /^(?:(?:npm|pnpm|bun|yarn) run build|(?:pnpm|yarn) build|cargo build(?: --release)?|go build|vite build)$/;

interface BuildRequest {
  sessionId: string;
  agentId?: string;
  callId: string;
  root: string;
  cwd: string;
  command: string;
  background: boolean;
  share: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  policy: unknown;
  canJoin: (otherSessionId: string) => Promise<boolean>;
}

interface Result {
  callId: string;
  name: string;
  output: string;
  isError: boolean;
  durationMs: number;
}

interface Build {
  sessionId: string;
  agentId?: string;
  key: string | null;
  command: string;
  finished: Promise<boolean>;
}

// One backend process owns the machine's agent shell jobs. Other projects
// see only contention. No result cache, environment values or command logs.
let running: Build | undefined;

export function buildPresence(sessionId: string, agentId: string) {
  if (running?.sessionId !== sessionId || running.agentId !== agentId) return undefined;
  return running.key ? { shareBuild: true, command: running.command } : { busy: true };
}

function executionKey(request: BuildRequest): string | null {
  if (
    !request.share ||
    !SHAREABLE.test(request.command) ||
    !isContainedBy(request.root, request.cwd)
  )
    return null;
  return createHash('sha256')
    .update(
      JSON.stringify([
        request.root,
        request.cwd,
        request.command,
        request.timeoutMs,
        request.policy,
        getSafeSubprocessEnv(),
        process.env.KORY_COMPUTER_USE_WINDOW_CAPTURE,
        process.env.KORY_SKILL_EVAL_COMPUTER_USE,
      ]),
    )
    .digest('hex');
}

/** Include ignored files and dependencies. Inode and change time catch
 * replacements and backdated edits. Only the agreed outputs are exempt.
 * Refuse reuse on incomplete scans, external links or linked worktrees. */
async function snapshot(root: string, command: string): Promise<string | null> {
  const deadline = Date.now() + 5000;
  const digest = createHash('sha256');
  let count = 0;
  try {
    if (root === parse(root).root || root === canonicalizePath(homedir())) return null;
    const executable = findExecutableOnPath(command.split(' ')[0]);
    if (!executable) return null;
    const binary = canonicalizePath(executable);
    const metadata = await lstat(binary, { bigint: true });
    digest.update([binary, metadata.dev, metadata.ino, metadata.ctimeNs, metadata.size].join(':'));
    const directories = [root];
    while (directories.length) {
      const dir = directories.pop()!;
      if (canonicalizePath(dir) !== dir) return null;
      const names = await readdir(dir);
      count += names.length;
      if (count > 150000 || Date.now() > deadline) return null;
      names.sort();
      for (let index = 0; index < names.length; index += 48) {
        const batch = names.slice(index, index + 48);
        const stats = await Promise.all(
          batch.map((name) => lstat(join(dir, name), { bigint: true })),
        );
        for (const [offset, stat] of stats.entries()) {
          const name = batch[offset];
          const file = join(dir, name);
          if (stat.isDirectory()) {
            if (dir === root && ['dist', 'build', 'target'].includes(name)) continue;
            if (dir === join(root, '.git') && name === 'objects') continue;
            directories.push(file);
            digest.update(
              JSON.stringify([file, String(stat.dev), String(stat.ino), String(stat.mode)]),
            );
          } else {
            if (name === '.git') return null;
            if (stat.isSymbolicLink()) {
              if (!isContainedBy(root, canonicalizePath(file))) return null;
            } else if (!stat.isFile()) return null;
            digest.update(
              JSON.stringify([
                file,
                ...[stat.dev, stat.ino, stat.mode, stat.ctimeNs, stat.mtimeNs, stat.size].map(
                  String,
                ),
              ]),
            );
          }
        }
      }
    }
    return digest.digest('hex');
  } catch {
    return null;
  }
}

function result(request: BuildRequest, output: string, isError = true): Result {
  return { name: 'bash', callId: request.callId, durationMs: 0, isError, output };
}

async function joinBuild(request: BuildRequest, build: Build): Promise<Result> {
  if (
    !build.key ||
    build.key !== executionKey(request) ||
    !(await request.canJoin(build.sessionId))
  ) {
    return result(
      request,
      'Another build is running. No command started. Coordinate with your project and retry after it finishes.',
    );
  }
  if (request.signal?.aborted) return result(request, 'Cancelled before joining the build.');
  const timeout = AbortSignal.timeout(request.timeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  let stop!: () => void;
  try {
    const stopped = new Promise<false>((resolve) => {
      stop = () => resolve(false);
      signal.addEventListener('abort', stop, { once: true });
    });
    const success = await Promise.race([build.finished, stopped]);
    if (signal.aborted)
      return result(request, 'Stopped waiting. The shared build was left running.');
    if (
      !success ||
      executionKey(request) !== build.key ||
      !(await request.canJoin(build.sessionId))
    ) {
      return result(
        request,
        'No command started. The shared build failed or its inputs could not be verified. Check the workspace before retrying.',
      );
    }
    return result(
      request,
      'Exit code: 0\nJoined an identical successful build in this checkout. Reuse its artifacts. No second command ran.',
      false,
    );
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** Called only after each caller's own policy, sandbox and approval gates.
 * The caller may stop waiting while the actual child continues to run. */
export async function coordinateBuild(
  request: BuildRequest,
  execute: (track: (exit: Promise<number>) => void) => Promise<Result>,
): Promise<Result> {
  if (!HEAVY.test(request.command) && !request.share) return execute(() => {});
  if (request.background || /(?:^|[^&>])&(?:$|[^&>])/.test(request.command))
    return result(
      request,
      'Build jobs require foreground execution so capacity stays reserved through process exit.',
    );
  if (request.share && !SHAREABLE.test(request.command))
    return result(
      request,
      'Sharing needs a standalone supported build. Use a normal foreground command for other work.',
    );
  if (running) return joinBuild(request, running);
  const key = executionKey(request);
  let finish!: (success: boolean) => void;
  const finished = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  const build: Build = {
    sessionId: request.sessionId,
    agentId: request.agentId,
    command: request.command,
    key,
    finished,
  };
  running = build;
  let child: Promise<number> | undefined;
  let reusable = false;
  try {
    const before = key && (await snapshot(request.root, request.command));
    if (!before) build.key = null;
    // A scan yields to the event loop. Recheck the authorized directory
    // before handing it to the runner, including for unsandboxed managers.
    if (
      key &&
      (canonicalizePath(request.root) !== request.root ||
        canonicalizePath(request.cwd) !== request.cwd ||
        executionKey(request) !== key)
    ) {
      return result(
        request,
        'Build location or environment changed after approval. Review the command again.',
      );
    }
    if (request.signal?.aborted) return result(request, 'Cancelled before starting the build.');
    const output = await execute((exit) => {
      child = exit;
    });
    if (before && !request.signal?.aborted && !output.isError) {
      reusable =
        before === (await snapshot(request.root, request.command)) && executionKey(request) === key;
    }
    return output;
  } finally {
    // A stopped wait or a timeout's bounded reap can return before the child.
    laneRun('bash.build-release', async () => {
      let success = false;
      try {
        success = (await child) === 0 && reusable;
      } finally {
        finish(success);
        if (running === build) running = undefined;
      }
    });
  }
}
