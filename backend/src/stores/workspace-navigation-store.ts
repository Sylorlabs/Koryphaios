import { createHash } from 'node:crypto';
import { existsSync, realpathSync, readdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import type { Database } from 'bun:sqlite';
import type { ProjectIdentity } from '@koryphaios/shared';
import { WORKSPACE_MARKER } from '../memory/unified-memory';
import { ProjectIdentityStore } from './project-identity-store';

const NAVIGATION_ID = 'local-desktop';
const MAX_WORKSPACE_PROJECTS = 2_000;

type NavigationRow = {
  workspace_root: string | null;
  selected_project: string | null;
  unavailable_workspace: string | null;
  unavailable_project: string | null;
  hidden_projects: string | null;
  opened_projects: string | null;
  updated_at: number;
};

/** Path lists are stored as JSON so one row can carry both sets. A malformed
 *  or absent value means "no entries" — navigation must never fail to load
 *  because a list is unreadable. */
function parsePathList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '');
  } catch {
    return [];
  }
}

function serializePathList(paths: string[]): string | null {
  const unique = [...new Set(paths.filter((path) => path.trim() !== ''))];
  return unique.length ? JSON.stringify(unique) : null;
}

export interface WorkspaceProjectEntry {
  path: string;
  name: string;
  modifiedAt: number;
  identity?: ProjectIdentity;
}

export interface WorkspaceNavigationSnapshot {
  workspaceRoot: string | null;
  selectedProject: string | null;
  projects: WorkspaceProjectEntry[];
  revision: string;
  unavailableWorkspace: string | null;
  unavailableProject: string | null;
  /** Projects the reader closed. They stay out of the listing until reopened. */
  hiddenProjects: string[];
  /** Projects the reader opened. An opened project keeps its sidebar entry
   *  even when it has no chats left. */
  openedProjects: string[];
  /** Monotonic write sequence — clients discard snapshots older than the last applied one. */
  seq: number;
  projectIdentities?: Record<string, ProjectIdentity>;
}

function isFilesystemRoot(path: string): boolean {
  const normalized = resolve(path);
  return normalized === parse(normalized).root;
}

function isBroadDirectory(path: string): boolean {
  const normalized = resolve(path);
  return (
    isFilesystemRoot(normalized) ||
    normalized === resolve(homedir()) ||
    normalized === resolve(dirname(homedir())) ||
    normalized === resolve(tmpdir())
  );
}

function canonicalDirectory(path: string, label: string): string {
  const trimmed = path.trim();
  if (!trimmed || !isAbsolute(trimmed)) throw new Error(`${label} must be an absolute path`);
  const resolved = resolve(trimmed);
  if (isFilesystemRoot(resolved)) throw new Error(`${label} is too broad`);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new Error(`${label} is unavailable`);
  }
  return realpathSync(resolved);
}

/** Resolve symlinks on the longest existing prefix so two spellings of the
 *  same folder (e.g. macOS `/var` vs `/private/var`) compare equal, even when
 *  the folder itself is gone. */
function comparablePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return '';
  const resolved = resolve(trimmed);
  const missing: string[] = [];
  let current = resolved;
  for (let hops = 0; hops < 64; hops++) {
    try {
      const canonical = realpathSync(current);
      return missing.length ? join(canonical, ...missing.reverse()) : canonical;
    } catch {
      const parent = dirname(current);
      if (parent === current) break;
      missing.push(basename(current));
      current = parent;
    }
  }
  return resolved;
}

/** Resolve a project path for a close request.
 *
 *  The folder may be gone — deleted, moved, unmounted, or never created by a
 *  chat that carried its own working directory. Closing an entry is a
 *  navigation change, not filesystem work, so it must not require the
 *  directory to still exist: canonicalise the longest existing prefix and keep
 *  the missing tail, and return `null` for a request that identifies nothing. */
function closeTarget(path: string): string | null {
  const trimmed = path.trim();
  if (!trimmed) return null;
  if (isFilesystemRoot(resolve(trimmed))) return null;
  return comparablePath(trimmed);
}

/** Hidden entries keep every spelling the reader closed or the sidebar uses.
 *  The workspace listing reports canonical paths, while chat-derived sidebar
 *  entries carry the raw session working directory (an unresolved symlink such
 *  as macOS `/var` → `/private/var`). Keeping both means a snapshot hides the
 *  project no matter which spelling the sidebar asks about; exact duplicates
 *  collapse. */
function withHiddenPaths(current: string[], target: string, requested: string): string[] {
  const next = [...current];
  for (const entry of [target, requested]) {
    const value = entry.trim();
    if (value && !next.includes(value)) next.push(value);
  }
  return next;
}

/** Workspace roots become folder lists, so the broad ones stay rejected:
 *  `openWorkspace` must never enumerate a home or temp directory. */
export function validateWorkspaceRoot(path: string): string {
  const trimmed = path.trim();
  const resolved = resolve(trimmed);
  // Compare the requested path, not its realpath — home and tmpdir can sit
  // behind symlinks (macOS /var → /private/var) and would slip past otherwise.
  if (trimmed && isAbsolute(trimmed) && isBroadDirectory(resolved)) {
    throw new Error('Workspace root is too broad');
  }
  return canonicalDirectory(trimmed, 'Workspace root');
}

function listImmediateProjects(root: string): WorkspaceProjectEntry[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.'))
    .flatMap((entry) => {
      const path = join(root, entry.name);
      try {
        if (!entry.isDirectory() || !statSync(path).isDirectory()) return [];
        const canonical = realpathSync(path);
        const stat = statSync(canonical);
        return [{ path: canonical, name: basename(canonical), modifiedAt: stat.mtimeMs }];
      } catch {
        // A folder can disappear between readdir and stat. The next snapshot
        // will observe the new state; never retain the stale entry.
        return [];
      }
    })
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }))
    .slice(0, MAX_WORKSPACE_PROJECTS);
}

function findRegisteredWorkspaceRoot(project: string): string | null {
  let current = dirname(project);
  for (let hops = 0; hops < 16; hops++) {
    if (!current || current === dirname(current)) return null;
    if (existsSync(join(current, WORKSPACE_MARKER))) return current;
    current = dirname(current);
  }
  return null;
}

function snapshotRevision(
  workspaceRoot: string | null,
  selectedProject: string | null,
  projects: WorkspaceProjectEntry[],
  unavailableWorkspace: string | null,
  unavailableProject: string | null,
  hiddenProjects: string[],
  openedProjects: string[],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        workspaceRoot,
        selectedProject,
        projects,
        unavailableWorkspace,
        unavailableProject,
        hiddenProjects: [...hiddenProjects].sort(),
        openedProjects: [...openedProjects].sort(),
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

export class WorkspaceNavigationStore {
  private readonly identityStore: ProjectIdentityStore;

  constructor(private readonly database: Database) {
    this.identityStore = new ProjectIdentityStore(database);
  }

  private readRow(): NavigationRow {
    return (
      this.database
        .query<NavigationRow, [string]>(
          `SELECT workspace_root, selected_project, unavailable_workspace, unavailable_project,
                  hidden_projects, opened_projects, updated_at
           FROM workspace_navigation WHERE id = ?`,
        )
        .get(NAVIGATION_ID) ?? {
        workspace_root: null,
        selected_project: null,
        unavailable_workspace: null,
        unavailable_project: null,
        hidden_projects: null,
        opened_projects: null,
        updated_at: 0,
      }
    );
  }

  private write(
    workspaceRoot: string | null,
    selectedProject: string | null,
    unavailableWorkspace: string | null = null,
    unavailableProject: string | null = null,
    hiddenProjects?: string[],
    openedProjects?: string[],
  ): void {
    const current = this.readRow();
    // Monotonic sequence: equal-millisecond writes still advance, so clients
    // can discard stale snapshots that arrive after newer ones.
    const seq = Math.max(Date.now(), current.updated_at + 1);
    this.database.run(
      `INSERT INTO workspace_navigation (
         id, workspace_root, selected_project, unavailable_workspace, unavailable_project,
         hidden_projects, opened_projects, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         workspace_root = excluded.workspace_root,
         selected_project = excluded.selected_project,
         unavailable_workspace = excluded.unavailable_workspace,
         unavailable_project = excluded.unavailable_project,
         hidden_projects = excluded.hidden_projects,
         opened_projects = excluded.opened_projects,
         updated_at = excluded.updated_at`,
      [
        NAVIGATION_ID,
        workspaceRoot,
        selectedProject,
        unavailableWorkspace,
        unavailableProject,
        serializePathList(hiddenProjects ?? parsePathList(current.hidden_projects)),
        serializePathList(openedProjects ?? parsePathList(current.opened_projects)),
        seq,
      ],
    );
  }

  openWorkspace(path: string): WorkspaceNavigationSnapshot {
    const root = validateWorkspaceRoot(path);
    const current = this.readRow();
    this.write(
      root,
      null,
      null,
      null,
      parsePathList(current.hidden_projects).filter((entry) => comparablePath(entry) !== root),
      [...parsePathList(current.opened_projects), root],
    );
    return this.snapshot();
  }

  selectProject(path: string): WorkspaceNavigationSnapshot {
    const project = canonicalDirectory(path, 'Project directory');
    const current = this.readRow();
    let workspaceRoot: string | null = null;

    if (current.workspace_root) {
      try {
        const currentRoot = validateWorkspaceRoot(current.workspace_root);
        // The workspace root itself is a valid working project — working in
        // the root workspace must not detach the workspace context.
        if (project === currentRoot || dirname(project) === currentRoot)
          workspaceRoot = currentRoot;
      } catch {
        // A stale workspace must not prevent selecting a current project.
      }
    }

    if (!workspaceRoot) {
      const registeredRoot = findRegisteredWorkspaceRoot(project);
      if (registeredRoot && dirname(project) === registeredRoot) workspaceRoot = registeredRoot;
    }

    // Opening a project is the one action that reverses a close, so it always
    // clears the hidden entry and records the project as opened.
    this.write(
      workspaceRoot,
      project,
      null,
      null,
      parsePathList(current.hidden_projects).filter((entry) => comparablePath(entry) !== project),
      [...parsePathList(current.opened_projects), project],
    );
    return this.snapshot();
  }

  deselectProject(): WorkspaceNavigationSnapshot {
    const current = this.readRow();
    this.write(current.workspace_root, null, current.unavailable_workspace, null);
    return this.snapshot();
  }

  /** Close a project.
   *
   *  Closing is a durable navigation change: the project is recorded in the
   *  hidden list, so it leaves the listing, and stays out even though a
   *  workspace child is otherwise rediscovered from the filesystem on every
   *  snapshot. Selecting it again is the one action that brings it back.
   *
   *  Closing the workspace root closes the workspace itself. A project whose
   *  folder is already gone still needs removing, so a path that no longer
   *  resolves is matched best-effort and never rejected; a request that
   *  identifies nothing (empty or root path) is a successful no-op. */
  closeProject(path: string): WorkspaceNavigationSnapshot {
    const target = closeTarget(path);
    const current = this.readRow();
    if (!target) return this.snapshot();

    const matches = (value: string | null): boolean =>
      value !== null && value.trim() !== '' && comparablePath(value) === target;

    const hidden = withHiddenPaths(
      parsePathList(current.hidden_projects),
      target,
      resolve(path.trim()),
    );
    // A closed project is no longer opened; the flag exists to keep an empty
    // project visible, and a closed project must not come back that way.
    const opened = parsePathList(current.opened_projects).filter(
      (entry) => comparablePath(entry) !== target,
    );

    // A workspace root that has vanished from disk still identifies itself by
    // its recorded path, so this check cannot depend on validateWorkspaceRoot.
    if (matches(current.workspace_root)) {
      this.write(null, null, null, null, hidden, opened);
      return this.snapshot();
    }

    let workspaceRoot: string | null = null;
    if (current.workspace_root) {
      try {
        workspaceRoot = validateWorkspaceRoot(current.workspace_root);
      } catch {
        // A stale workspace must not block closing the project itself.
        workspaceRoot = null;
      }
    }

    // A vanished selection was already rolled back into unavailable_project by
    // the snapshot; closing it dismisses that recovery notice. Closing anything
    // else still hides the project, so its chats stop listing beside it.
    this.write(
      workspaceRoot,
      matches(current.selected_project) ? null : current.selected_project,
      matches(current.unavailable_workspace) ? null : current.unavailable_workspace,
      matches(current.unavailable_project) ? null : current.unavailable_project,
      hidden,
      opened,
    );
    return this.snapshot();
  }

  acknowledgeUnavailable(): WorkspaceNavigationSnapshot {
    const current = this.readRow();
    this.write(current.workspace_root, current.selected_project);
    return this.snapshot();
  }

  clear(): WorkspaceNavigationSnapshot {
    this.write(null, null, null, null, [], []);
    return this.snapshot();
  }

  /** Persisted navigation inputs for callers that validate and list folders asynchronously. */
  inventoryPaths(): Pick<
    WorkspaceNavigationSnapshot,
    'workspaceRoot' | 'selectedProject' | 'hiddenProjects' | 'openedProjects'
  > {
    const row = this.readRow();
    return {
      workspaceRoot: row.workspace_root,
      selectedProject: row.selected_project,
      hiddenProjects: parsePathList(row.hidden_projects),
      openedProjects: parsePathList(row.opened_projects),
    };
  }

  snapshot(): WorkspaceNavigationSnapshot {
    const row = this.readRow();
    const hiddenProjects = parsePathList(row.hidden_projects);
    const openedProjects = parsePathList(row.opened_projects);
    // Compare by resolved path: a hidden entry may be stored as a raw alias
    // (e.g. `/var/...`) while the listing carries the canonical path.
    const hidden = new Set(hiddenProjects.map((entry) => comparablePath(entry) || entry));
    let workspaceRoot = row.workspace_root;
    let selectedProject = row.selected_project;
    let unavailableWorkspace = row.unavailable_workspace;
    let unavailableProject = row.unavailable_project;
    let projects: WorkspaceProjectEntry[] = [];

    if (workspaceRoot) {
      try {
        workspaceRoot = canonicalDirectory(workspaceRoot, 'Workspace root');
        // Children are rediscovered from disk, so a closed project has to be
        // filtered here: it has no persisted entry to delete.
        projects = listImmediateProjects(workspaceRoot).filter(
          (project) => !hidden.has(project.path),
        );
      } catch {
        unavailableWorkspace = workspaceRoot;
        if (selectedProject) unavailableProject = selectedProject;
        workspaceRoot = null;
        selectedProject = null;
      }
    }

    if (selectedProject) {
      try {
        selectedProject = canonicalDirectory(selectedProject, 'Project directory');
        // The workspace root is a valid selection even though it is not part
        // of the immediate-children project list.
        const isWorkspaceRootSelection = workspaceRoot === selectedProject;
        if (
          workspaceRoot &&
          !isWorkspaceRootSelection &&
          !projects.some((project) => project.path === selectedProject)
        ) {
          unavailableProject = selectedProject;
          selectedProject = null;
        }
      } catch {
        unavailableProject = selectedProject;
        selectedProject = null;
      }
    }

    // A closed project must never stay selected, or the closed entry would
    // reappear as the current project instead of leaving the listing.
    if (selectedProject && hidden.has(selectedProject)) selectedProject = null;

    if (!workspaceRoot && selectedProject) {
      projects = [
        {
          path: selectedProject,
          name: basename(selectedProject),
          modifiedAt: statSync(selectedProject).mtimeMs,
        },
      ];
    }

    const healed =
      workspaceRoot !== row.workspace_root ||
      selectedProject !== row.selected_project ||
      unavailableWorkspace !== row.unavailable_workspace ||
      unavailableProject !== row.unavailable_project;
    if (healed) {
      this.write(workspaceRoot, selectedProject, unavailableWorkspace, unavailableProject);
    }

    const identityPaths = [
      ...projects.map((project) => project.path),
      ...(selectedProject ? [selectedProject] : []),
    ];
    const projectIdentities = identityPaths.length
      ? this.identityStore.list(identityPaths)
      : undefined;
    if (projectIdentities) {
      projects = projects.map((project) => ({
        ...project,
        identity: projectIdentities[project.path],
      }));
    }

    return {
      workspaceRoot,
      selectedProject,
      projects,
      revision: snapshotRevision(
        workspaceRoot,
        selectedProject,
        projects,
        unavailableWorkspace,
        unavailableProject,
        hiddenProjects,
        openedProjects,
      ),
      unavailableWorkspace,
      unavailableProject,
      hiddenProjects,
      openedProjects,
      seq: this.readRow().updated_at,
      projectIdentities,
    };
  }

  /** Snapshot plus whether the filesystem self-heal wrote a new state —
   *  callers (GET /state) broadcast when true so other windows learn. */
  snapshotWithStatus(): { snapshot: WorkspaceNavigationSnapshot; healed: boolean } {
    const before = this.readRow().updated_at;
    const snapshot = this.snapshot();
    return { snapshot, healed: snapshot.seq !== before };
  }
}
