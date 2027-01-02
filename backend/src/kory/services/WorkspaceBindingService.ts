// WorkspaceBindingService — per-chat workspace binding and worktree
// operations, extracted from KoryManager.
//
// One service owns the lane: resolving a session's working directory (with
// in-flight coalescing and epoch-guarded caching), the isolate_chat copy
// lifecycle, merge_chat_back, and the worktree inventory/conflict-recovery
// accessors that surface a blocked reconcile.
//
// The session store, workspace managers and event emission stay
// manager-owned; the service reaches them through the narrow
// WorkspaceBindingHost seam. Every host entry is late-bound so tests that
// swap `manager.sessions`, `manager.workers` or `manager.getWorktreeMode` —
// or build a bare `Object.create(KoryManager.prototype)` double — keep
// intercepting this lane exactly as they did on KoryManager itself.

import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import type { Session, WSMessage } from '@koryphaios/shared';

import { ConflictError } from '../../errors/types';
import { discardTree } from '../../runtime/discard-tree';
import { canonicalizePath } from '../../runtime/platform';
import type { ISessionStore } from '../../stores/session-store';
import { GitExecutor } from '../git-executor';
import {
  avoidCommittingKoryState,
  createSessionWorkspace,
  releaseSessionWorkspaceOwnership,
  sessionSettingsRoot,
  sessionWorkspaceOwnership,
} from '../session-workspace';
import type { ReconcileResult, WorkspaceManager, WorktreeStatus } from '../workspace-manager';
import type { SessionRuntimeRegistry } from './SessionRuntime';

/** Seams into KoryManager, read at call time: store fields can be swapped
 *  after construction and `workspaceManager` is assigned asynchronously once
 *  its init probe resolves. */
export interface WorkspaceBindingHost {
  emitWSMessage(sessionId: string, type: string, payload: WSMessage['payload']): void;
  sessionStore(): ISessionStore | undefined;
  workingDirectory(): string;
  getWorktreeMode(sessionId: string): 'auto' | 'always' | 'never';
  workspaceManager(): WorkspaceManager | null;
  workspaceForSession(sessionId: string): Promise<WorkspaceManager | null | undefined>;
  hasSessionWorkers(sessionId: string): boolean;
}

export interface WorkspaceBindingServiceDependencies {
  runtimes: SessionRuntimeRegistry;
  host: WorkspaceBindingHost;
}

export class WorkspaceBindingService {
  constructor(private readonly deps: WorkspaceBindingServiceDependencies) {}

  private get host(): WorkspaceBindingHost {
    return this.deps.host;
  }

  // ─── Worktree inventory and conflict recovery ──────────────────────────
  // A reconcile that cannot merge cleanly leaves the user's checkout untouched
  // and parks the work on its branch. These accessors are how that state
  // becomes visible and actionable instead of silently occupying disk.

  /** Active worktrees, capacity, and branches awaiting resolution. */
  getWorkspaceStatus(sessionId?: string): WorktreeStatus | null | Promise<WorktreeStatus | null> {
    if (sessionId)
      return this.host
        .workspaceForSession(sessionId)
        .then((manager) => manager?.getStatus() ?? null);
    return this.host.workspaceManager()?.getStatus() ?? null;
  }

  /** Retry a previously conflicted merge after the destination has moved. */
  async applyWorktreeResolution(taskId: string, sessionId?: string): Promise<ReconcileResult> {
    const manager = sessionId
      ? await this.host.workspaceForSession(sessionId)
      : this.host.workspaceManager();
    if (!manager) {
      return {
        success: false,
        outcome: 'error',
        conflicts: [],
        message: 'Worktree isolation is not available for this project',
      };
    }
    return manager.applyResolution(taskId);
  }

  /** Drop a pending resolution and delete the branch holding its work. */
  async discardWorktreeResolution(
    taskId: string,
    sessionId?: string,
  ): Promise<{ success: boolean; message: string }> {
    const manager = sessionId
      ? await this.host.workspaceForSession(sessionId)
      : this.host.workspaceManager();
    if (!manager) {
      return { success: false, message: 'Worktree isolation is not available for this project' };
    }
    return manager.discardResolution(taskId);
  }

  async resolveSessionWorkingDirectory(sessionId: string): Promise<string> {
    const pending = this.deps.runtimes.peek(sessionId)?.workspacePreparation;
    if (pending) return pending;
    // Keep concurrent callers coalesced, but do not negative-cache a
    // filesystem/configuration failure. A mount can come back, a checkout can
    // be restored, or the session binding can be repaired while the app is
    // open; the next Git/status request must re-read that state immediately.
    const preparation = this.prepareSessionWorkingDirectory(sessionId).finally(() => {
      {
        const r = this.deps.runtimes.peek(sessionId);
        if (r) r.workspacePreparation = undefined;
      }
    });
    this.deps.runtimes.get(sessionId).workspacePreparation = preparation;
    return preparation;
  }

  private async prepareSessionWorkingDirectory(sessionId: string): Promise<string> {
    // The session's workspace binding can change while a prepare is in flight
    // (isolate_chat/merge_chat_back). Cache the result only when this runtime
    // is still the same generation — a stale resolution never poisons workingDir.
    const ownerRuntime = this.deps.runtimes.peek(sessionId);
    const epoch = ownerRuntime?.workspaceEpoch ?? 0;
    const cacheResolution = (resolved: string): string => {
      const r = this.deps.runtimes.peek(sessionId);
      if (r && r === ownerRuntime && r.workspaceEpoch === epoch) r.workingDir = resolved;
      return resolved;
    };
    const sessionStore = this.host.sessionStore();
    const session = await sessionStore?.get(sessionId);
    if (!session || !sessionStore) throw new Error(`Session ${sessionId} is unavailable`);
    let workspace = session.gitWorkspace;
    // A regular folder chat is intentionally in-place. Do not migrate legacy
    // rows or create a private copy merely because the chat is being used for
    // the first time. Revision-picker chats remain explicitly isolated.
    if (!workspace) {
      const source = session.workingDirectory;
      if (!source) {
        workspace = await createSessionWorkspace(this.host.workingDirectory(), { empty: true });
        const updated = await sessionStore.update(
          sessionId,
          { gitWorkspace: workspace },
          session.version,
        );
        if (!updated)
          throw new ConflictError(
            'Chat changed while its workspace was prepared; retry. The new checkout has been preserved.',
          );
        this.host.emitWSMessage(sessionId, 'session.updated', { session: updated });
      } else {
        const requested = resolve(source);
        let resolved: string;
        try {
          resolved = canonicalizePath(requested);
          if (!statSync(resolved).isDirectory()) throw new Error('Not a directory');
        } catch (cause) {
          const error = new ConflictError(`Session project folder is unavailable: ${requested}`);
          error.cause = cause;
          throw error;
        }
        return cacheResolution(resolved);
      }
    }
    if (workspace.isolation !== 'independent-repository') {
      throw new Error('Unsupported chat workspace mode');
    }
    const requested = resolve(workspace.path);
    if (
      !existsSync(requested) ||
      !statSync(requested).isDirectory() ||
      !sessionWorkspaceOwnership(requested)
    ) {
      throw new ConflictError(
        `Isolated chat workspace is unavailable: ${requested}. Restore it before continuing; execution will not fall back to the source project.`,
      );
    }
    const resolved = realpathSync(requested);
    const owner = sessionWorkspaceOwnership(resolved)!;
    const gitDirectory = join(owner.checkout, '.git');
    if (!statSync(gitDirectory).isDirectory() || realpathSync(gitDirectory) !== gitDirectory) {
      throw new Error(
        'Chat Git metadata has been redirected; refusing shared-repository execution',
      );
    }
    return cacheResolution(resolved);
  }

  /** Drop every cached workspace resolution so the next one re-reads the
   *  session's new gitWorkspace binding. The epoch bump also stops an
   *  in-flight prepare from caching the old directory afterwards. */
  private invalidateSessionWorkspaceBinding(sessionId: string): void {
    const runtime = this.deps.runtimes.get(sessionId);
    runtime.workspaceEpoch += 1;
    runtime.workingDir = undefined;
    runtime.workspacePreparation = undefined;
  }

  /** Persist a workspace-binding change AFTER the slow Git work is done. The
   *  version read at the start of isolate/merge-back is stale by now — any
   *  session write in between (title generation, overrides) would make the
   *  optimistic update fail after the side effect already happened. Re-read
   *  the session, let `expect` verify the binding is still what the operation
   *  assumes, then update with the fresh version; one retry covers a version
   *  bump between the re-read and the update. */
  private async rebindSessionWorkspace(
    sessionId: string,
    next: Session['gitWorkspace'] | null,
    verify: (fresh: Session) => void,
    onStaleVersion: string,
  ): Promise<Session> {
    const sessionStore = this.host.sessionStore();
    if (!sessionStore) throw new Error(`Session ${sessionId} is unavailable`);
    for (let attempt = 0; attempt < 2; attempt++) {
      const fresh = await sessionStore.get(sessionId);
      if (!fresh) throw new Error(`Session ${sessionId} is unavailable`);
      verify(fresh);
      const updated = await sessionStore.update(sessionId, { gitWorkspace: next }, fresh.version);
      if (updated) return updated;
    }
    throw new ConflictError(onStaleVersion);
  }

  /** isolate_chat: move this chat's execution into an independent repository
   *  copy cloned from the folder's last commit. Uncommitted folder work stays
   *  in the folder; the rest of the turn runs denied for mutations, and the
   *  host continues the task in the copy with an automatic follow-up turn. */
  async isolateSessionWorkspace(
    sessionId: string,
    reason: string,
  ): Promise<{ path: string; sourceDirectory: string }> {
    const sessionStore = this.host.sessionStore();
    const session = await sessionStore?.get(sessionId);
    if (!session || !sessionStore) throw new Error(`Session ${sessionId} is unavailable`);
    if (session.gitWorkspace) {
      throw new Error('This chat already runs in its own workspace — nothing to isolate.');
    }
    if (this.host.getWorktreeMode(sessionId) === 'never') {
      throw new Error('Worktree is Off for this chat; it keeps working in the folder.');
    }
    const configuredDir = session.workingDirectory?.trim();
    if (!configuredDir) throw new Error('This chat has no project folder to isolate from.');
    let source: string;
    try {
      source = canonicalizePath(resolve(configuredDir));
      if (!statSync(source).isDirectory()) throw new Error('Not a directory');
    } catch {
      throw new Error(`The project folder is unavailable: ${configuredDir}`);
    }
    if (this.host.hasSessionWorkers(sessionId)) {
      throw new Error(
        'A worker of this chat is still running; wait for it to finish before isolating.',
      );
    }
    if (this.deps.runtimes.peek(sessionId)?.mutatedInPlaceThisTurn) {
      throw new Error('This turn already edited files in place; ask the user before isolating.');
    }
    const sourceGit = new GitExecutor(source);
    const head = await sourceGit.exec(['rev-parse', '--verify', 'HEAD']);
    if (!head.success) {
      throw new Error('The project folder is not inside a Git repository with a commit.');
    }
    const branch = await sourceGit.exec(['symbolic-ref', '-q', '--short', 'HEAD']);
    if (!branch.success || !branch.stdout.trim()) {
      throw new Error('The folder is on a detached HEAD; switch it to a branch before isolating.');
    }
    const sourceBranch = branch.stdout.trim();
    const workspace = await createSessionWorkspace(source, {
      settingsRoot: sessionSettingsRoot(source),
    });
    const gitWorkspace = {
      ...workspace,
      autoIsolated: {
        sourceDirectory: source,
        sourceBranch,
        sourceHead: head.stdout.trim(),
        reason,
        isolatedAt: Date.now(),
      },
    };
    const updated = await this.rebindSessionWorkspace(
      sessionId,
      gitWorkspace,
      (fresh) => {
        if (fresh.gitWorkspace) {
          throw new ConflictError(
            'The chat gained a workspace while its copy was being prepared; nothing was rebound. The new checkout has been preserved.',
          );
        }
      },
      'The chat kept changing while its workspace was prepared; retry. The new checkout has been preserved.',
    );
    this.invalidateSessionWorkspaceBinding(sessionId);
    this.host.emitWSMessage(sessionId, 'session.updated', { session: updated });
    this.deps.runtimes.get(sessionId).workspaceRebindPending = {
      resume: true,
      note: `Chat moved into its own copy at ${workspace.path} (${reason}). Continuing the task there.`,
    };
    return { path: workspace.path, sourceDirectory: source };
  }

  /** Host commit identity for merge-back plumbing, resolved inside the repo it
   *  runs against; same convention as worktree reconcile. */
  private async resolveMergeBackIdentity(git: GitExecutor): Promise<Record<string, string>> {
    const name = await git.exec(['config', '--get', 'user.name']);
    const email = await git.exec(['config', '--get', 'user.email']);
    const authorName = name.success && name.stdout.trim() ? name.stdout.trim() : 'Koryphaios';
    const authorEmail =
      email.success && email.stdout.trim() ? email.stdout.trim() : 'agent@koryphaios.invalid';
    return {
      GIT_AUTHOR_NAME: authorName,
      GIT_AUTHOR_EMAIL: authorEmail,
      GIT_COMMITTER_NAME: authorName,
      GIT_COMMITTER_EMAIL: authorEmail,
    };
  }

  /** merge_chat_back: merge the auto-isolated copy's commits into the source
   *  folder's branch, then rebind the chat to the folder. The copy is kept on
   *  disk — chat repositories are preserved by policy. */
  async mergeSessionWorkspaceBack(
    sessionId: string,
    message?: string,
  ): Promise<{
    autoCommitted: boolean;
    mergedCommit?: string;
    filesChanged: number;
    noop: boolean;
  }> {
    const sessionStore = this.host.sessionStore();
    const session = await sessionStore?.get(sessionId);
    if (!session || !sessionStore) throw new Error(`Session ${sessionId} is unavailable`);
    const workspace = session.gitWorkspace;
    const auto = workspace?.autoIsolated;
    if (!workspace || !auto) {
      throw new Error('Only a chat that isolated itself with isolate_chat can merge back.');
    }
    if (this.host.hasSessionWorkers(sessionId)) {
      throw new Error(
        'A worker of this chat is still running; wait for it to finish before merging back.',
      );
    }
    const owner = sessionWorkspaceOwnership(workspace.path);
    if (!owner) {
      throw new Error(
        `The chat's copy is unavailable: ${workspace.path}. Restore it before merging back.`,
      );
    }
    const source = auto.sourceDirectory;
    const title = session.title.replaceAll('"', "'").replaceAll(/\s+/g, ' ').trim() || sessionId;
    // createSessionWorkspace placed a hooks-disabled dir beside the checkout;
    // reuse it so neither side can run repository-configured hooks.
    const hooksDir = join(dirname(owner.checkout), 'disabled-hooks');
    mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
    const gitPrefix = [
      '-c',
      `core.hooksPath=${hooksDir}`,
      '-c',
      'uploadpack.packObjectsHook=',
      '-c',
      'core.fsmonitor=false',
    ];
    // The copy is an owned checkout: GitExecutor confines its writes to it.
    // The source folder is not owned, so folder-side Git runs unsandboxed —
    // both sides still serialize on the shared git mutex for the whole merge.
    const copyGit = new GitExecutor(owner.checkout);
    const sourceGit = new GitExecutor(source);
    const merged = await copyGit.withLock(async () => {
      let autoCommitted = false;
      // Older preserved copies may predate the exclude written at isolation;
      // add it before checking status so runtime state is not auto-committed.
      await avoidCommittingKoryState(owner.checkout);
      const status = await copyGit.exec([
        ...gitPrefix,
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=normal',
      ]);
      if (!status.success) {
        throw new Error(`Could not check the copy's state: ${status.stderr}`);
      }
      if (status.stdout.length > 0) {
        const identity = await this.resolveMergeBackIdentity(copyGit);
        const add = await copyGit.exec([...gitPrefix, 'add', '-A']);
        if (!add.success) throw new Error(`Could not stage work in the copy: ${add.stderr}`);
        const commit = await copyGit.exec(
          [...gitPrefix, 'commit', '-m', `Kory: work from chat "${title}"`],
          { env: identity },
        );
        if (!commit.success) {
          throw new Error(`Could not commit work in the copy: ${commit.stderr}`);
        }
        autoCommitted = true;
      }
      const ahead = await copyGit.exec([
        ...gitPrefix,
        'rev-list',
        '--count',
        `${auto.sourceHead}..HEAD`,
      ]);
      const commits = ahead.success ? Number.parseInt(ahead.stdout.trim(), 10) || 0 : 0;
      let mergedCommit: string | undefined;
      let filesChanged = 0;
      if (commits > 0) {
        const currentBranch = await sourceGit.exec([
          ...gitPrefix,
          'symbolic-ref',
          '-q',
          '--short',
          'HEAD',
        ]);
        if (!currentBranch.success || currentBranch.stdout.trim() !== auto.sourceBranch) {
          const now =
            currentBranch.success && currentBranch.stdout.trim()
              ? currentBranch.stdout.trim()
              : 'a detached HEAD';
          throw new Error(
            `The folder is now on ${now}, not ${auto.sourceBranch}; switch back or merge manually.`,
          );
        }
        const tempRef = `refs/kory/merge-back/${sessionId}`;
        try {
          // Fetch HEAD, not the recorded clone-time branch: a revision switch
          // inside the copy moves its checkout without updating
          // gitWorkspace.branch, and the recorded ref would silently miss
          // commits made on the new branch.
          const fetch = await sourceGit.exec([
            ...gitPrefix,
            'fetch',
            '--no-tags',
            '--no-write-fetch-head',
            '--',
            owner.checkout,
            `HEAD:${tempRef}`,
          ]);
          if (!fetch.success) {
            throw new Error(`Could not fetch the chat's copy: ${fetch.stderr}`);
          }
          const identity = await this.resolveMergeBackIdentity(sourceGit);
          const mergeMessage = message ?? `Merge Kory chat "${title}" (${sessionId})`;
          const merge = await sourceGit.exec(
            [...gitPrefix, 'merge', '--no-ff', '--no-edit', '-m', mergeMessage, tempRef],
            { env: identity },
          );
          if (!merge.success) {
            const conflicts = await sourceGit.exec([
              ...gitPrefix,
              'diff',
              '--name-only',
              '--diff-filter=U',
            ]);
            const files = conflicts.stdout
              .split('\n')
              .map((file) => file.trim())
              .filter(Boolean);
            await sourceGit.exec([...gitPrefix, 'merge', '--abort']).catch(() => undefined);
            if (files.length > 0) {
              throw new Error(
                `Merging back conflicts in ${files.length} file${files.length === 1 ? '' : 's'}: ${files.join(', ')}. The chat stays isolated and the copy is preserved — resolve the conflict in the folder or coordinate with the other chat.`,
              );
            }
            throw new Error(`The merge was refused: ${(merge.stderr || merge.stdout).trim()}`);
          }
          mergedCommit = (await sourceGit.exec([...gitPrefix, 'rev-parse', 'HEAD'])).stdout.trim();
          const names = await sourceGit.exec([
            ...gitPrefix,
            'diff',
            '--name-only',
            `${auto.sourceHead}..${tempRef}`,
          ]);
          filesChanged = names.stdout.split('\n').filter((file) => file.trim()).length;
        } finally {
          await sourceGit.exec([...gitPrefix, 'update-ref', '-d', tempRef]);
        }
      }
      return { autoCommitted, mergedCommit, filesChanged };
    });
    const updated = await this.rebindSessionWorkspace(
      sessionId,
      null,
      (fresh) => {
        if (fresh.gitWorkspace?.path !== workspace.path) {
          throw new ConflictError(
            merged.mergedCommit
              ? `The merge already landed in the folder as ${merged.mergedCommit}, but the chat's workspace binding changed while merging back — inspect the chat and rebind or merge manually.`
              : "The chat's workspace binding changed while merging back; nothing was rebound.",
          );
        }
      },
      'The chat kept changing while merging back; retry.',
    );
    this.invalidateSessionWorkspaceBinding(sessionId);
    // Remove the temporary auto-isolated repository copy now that the work has
    // merged (or no-oped) and the session is rebound to the source folder. On
    // conflict, branch mismatch, or rebind error we threw above, so the copy
    // remains preserved on disk for manual recovery.
    releaseSessionWorkspaceOwnership(owner.checkout);
    discardTree(dirname(owner.checkout));
    this.host.emitWSMessage(sessionId, 'session.updated', { session: updated });
    this.deps.runtimes.get(sessionId).workspaceRebindPending = { resume: false, note: '' };
    return { ...merged, noop: merged.mergedCommit === undefined };
  }
}
