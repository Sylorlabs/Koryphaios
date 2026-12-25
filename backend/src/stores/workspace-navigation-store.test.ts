import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join, parse } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { isWindows } from '../runtime/platform';
import { WorkspaceNavigationStore } from './workspace-navigation-store';

const roots: string[] = [];

/** Resolve symlinks so comparisons match the canonical paths the store persists
 *  (macOS resolves /var → /private/var via realpathSync inside the store). */
function canonicalRoot(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function createStore(): { database: Database; store: WorkspaceNavigationStore } {
  const database = new Database(':memory:');
  database.exec(`
    CREATE TABLE workspace_navigation (
      id TEXT PRIMARY KEY,
      workspace_root TEXT,
      selected_project TEXT,
      unavailable_workspace TEXT,
      unavailable_project TEXT,
      hidden_projects TEXT,
      opened_projects TEXT,
      updated_at INTEGER NOT NULL
    );
  `);
  return { database, store: new WorkspaceNavigationStore(database) };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('WorkspaceNavigationStore', () => {
  test('rebuilds workspace children from the current filesystem on every snapshot', () => {
    const rawRoot = join(tmpdir(), `kory-workspace-${crypto.randomUUID()}`);
    roots.push(rawRoot);
    mkdirSync(join(rawRoot, 'alpha'), { recursive: true });
    const root = canonicalRoot(rawRoot);
    const { database, store } = createStore();

    expect(store.openWorkspace(root).projects.map((project) => project.name)).toEqual(['alpha']);

    renameSync(join(root, 'alpha'), join(root, 'beta'));
    const refreshed = store.snapshot();
    expect(refreshed.projects.map((project) => project.name)).toEqual(['beta']);
    expect(refreshed.workspaceRoot).toBe(root);
    database.close();
  });

  test('clears a workspace that disappears between application refreshes', () => {
    const rawRoot = join(tmpdir(), `kory-workspace-${crypto.randomUUID()}`);
    roots.push(rawRoot);
    mkdirSync(join(rawRoot, 'project'), { recursive: true });
    const root = canonicalRoot(rawRoot);
    const { database, store } = createStore();
    store.openWorkspace(root);

    rmSync(root, { recursive: true });
    const refreshed = store.snapshot();
    expect(refreshed.workspaceRoot).toBeNull();
    expect(refreshed.unavailableWorkspace).toBe(root);
    expect(refreshed.projects).toEqual([]);
    database.close();
  });

  test('clears a deleted selection without redirecting it to another project', () => {
    const rawRoot = join(tmpdir(), `kory-workspace-${crypto.randomUUID()}`);
    roots.push(rawRoot);
    mkdirSync(join(rawRoot, 'selected'), { recursive: true });
    mkdirSync(join(rawRoot, '.koryphaios'), { recursive: true });
    writeFileSync(join(rawRoot, '.koryphaios', 'workspace.json'), '{}');
    const root = canonicalRoot(rawRoot);
    const selected = join(root, 'selected');
    const { database, store } = createStore();

    store.openWorkspace(root);
    expect(store.selectProject(selected).selectedProject).toBe(selected);
    rmSync(selected, { recursive: true });

    const refreshed = store.snapshot();
    expect(refreshed.selectedProject).toBeNull();
    expect(refreshed.unavailableProject).toBe(selected);
    expect(refreshed.projects).toEqual([]);
    expect(new WorkspaceNavigationStore(database).snapshot().unavailableProject).toBe(selected);
    expect(store.acknowledgeUnavailable().unavailableProject).toBeNull();
    database.close();
  });

  test('persists only root and selection while a new store sees fresh children', () => {
    const rawRoot = join(tmpdir(), `kory-workspace-${crypto.randomUUID()}`);
    roots.push(rawRoot);
    mkdirSync(join(rawRoot, 'project'), { recursive: true });
    const root = canonicalRoot(rawRoot);
    const project = join(root, 'project');
    const { database, store } = createStore();
    store.openWorkspace(root);
    store.selectProject(project);

    mkdirSync(join(root, 'new-folder'));
    const restarted = new WorkspaceNavigationStore(database).snapshot();
    expect(restarted.selectedProject).toBe(project);
    expect(restarted.projects.map((entry) => entry.name)).toEqual(['new-folder', 'project']);
    database.close();
  });

  test('allows working in the workspace root without detaching the workspace', () => {
    const rawRoot = join(tmpdir(), `kory-workspace-${crypto.randomUUID()}`);
    roots.push(rawRoot);
    mkdirSync(join(rawRoot, 'alpha'), { recursive: true });
    const root = canonicalRoot(rawRoot);
    const { database, store } = createStore();
    store.openWorkspace(root);

    const selected = store.selectProject(root);
    expect(selected.selectedProject).toBe(root);
    expect(selected.workspaceRoot).toBe(root);
    // Survives a fresh snapshot: the root is not in the children list but is
    // still a legitimate selection.
    expect(store.snapshot().selectedProject).toBe(root);
    expect(store.snapshot().workspaceRoot).toBe(root);
    expect(store.snapshot().unavailableProject).toBeNull();
    database.close();
  });

  test('keeps the workspace attached when a child project is selected after the root', () => {
    const rawRoot = join(tmpdir(), `kory-workspace-${crypto.randomUUID()}`);
    roots.push(rawRoot);
    mkdirSync(join(rawRoot, 'alpha'), { recursive: true });
    const root = canonicalRoot(rawRoot);
    const { database, store } = createStore();
    store.openWorkspace(root);
    store.selectProject(root);
    const child = store.selectProject(join(root, 'alpha'));
    expect(child.selectedProject).toBe(join(root, 'alpha'));
    expect(child.workspaceRoot).toBe(root);
    database.close();
  });

  test('selects a home-directory project so its existing chats stay openable', () => {
    const { database, store } = createStore();
    const home = canonicalRoot(homedir());

    const selected = store.selectProject(home);
    expect(selected.selectedProject).toBe(home);
    expect(selected.projects.map((entry) => entry.name)).toEqual([basename(home)]);
    // Survives a fresh snapshot instead of being flagged unavailable.
    expect(store.snapshot().selectedProject).toBe(home);
    expect(store.snapshot().unavailableProject).toBeNull();
    database.close();
  });

  test('rejects the filesystem root as a project directory', () => {
    const { store } = createStore();
    expect(() => store.selectProject(parse(process.cwd()).root)).toThrow(
      'Project directory is too broad',
    );
  });

  test('closes a directly opened project by clearing its selection', () => {
    const rawRoot = join(tmpdir(), `kory-workspace-${crypto.randomUUID()}`);
    roots.push(rawRoot);
    mkdirSync(join(rawRoot, 'standalone'), { recursive: true });
    const project = join(canonicalRoot(rawRoot), 'standalone');
    const { database, store } = createStore();
    expect(store.selectProject(project).projects.map((entry) => entry.path)).toEqual([project]);

    const closed = store.closeProject(project);
    expect(closed.selectedProject).toBeNull();
    expect(closed.projects).toEqual([]);
    expect(new WorkspaceNavigationStore(database).snapshot().selectedProject).toBeNull();
    database.close();
  });

  test('closing a workspace child removes it from the listing until it is reopened', () => {
    const rawRoot = join(tmpdir(), `kory-workspace-${crypto.randomUUID()}`);
    roots.push(rawRoot);
    mkdirSync(join(rawRoot, 'alpha'), { recursive: true });
    mkdirSync(join(rawRoot, 'beta'), { recursive: true });
    const root = canonicalRoot(rawRoot);
    const project = join(root, 'alpha');
    const { database, store } = createStore();
    store.openWorkspace(root);
    store.selectProject(project);

    const closed = store.closeProject(project);
    expect(closed.selectedProject).toBeNull();
    expect(closed.workspaceRoot).toBe(root);
    // Children come from the filesystem, so the close has to be recorded for
    // the folder to stay gone on the next snapshot and after a restart.
    expect(closed.projects.map((entry) => entry.name)).toEqual(['beta']);
    expect(closed.hiddenProjects).toEqual([project]);
    expect(
      new WorkspaceNavigationStore(database)
        .snapshot()
        .projects.map((entry) => entry.name),
    ).toEqual(['beta']);

    const reopened = store.selectProject(project);
    expect(reopened.projects.map((entry) => entry.name)).toEqual(['alpha', 'beta']);
    expect(reopened.hiddenProjects).toEqual([]);
    expect(reopened.openedProjects).toContain(project);
    database.close();
  });

  test('closing through a symlink alias hides the canonical project from the listing', () => {
    if (isWindows()) return;
    const rawRoot = join(tmpdir(), `kory-workspace-${crypto.randomUUID()}`);
    roots.push(rawRoot);
    mkdirSync(join(rawRoot, 'real', 'alpha'), { recursive: true });
    mkdirSync(join(rawRoot, 'real', 'beta'), { recursive: true });
    const alias = join(rawRoot, 'alias');
    symlinkSync(join(rawRoot, 'real'), alias, 'dir');
    const root = canonicalRoot(join(rawRoot, 'real'));
    const alphaCanonical = join(root, 'alpha');
    const alphaAlias = join(alias, 'alpha');
    const { database, store } = createStore();
    store.openWorkspace(root);

    // The sidebar identifies a chat-derived project by its raw working
    // directory, which can be an unresolved symlink spelling.
    const closed = store.closeProject(alphaAlias);
    expect(closed.hiddenProjects).toContain(alphaAlias);
    expect(closed.hiddenProjects).toContain(alphaCanonical);
    expect(closed.projects.map((entry) => entry.name)).toEqual(['beta']);
    expect(
      new WorkspaceNavigationStore(database)
        .snapshot()
        .projects.map((entry) => entry.name),
    ).toEqual(['beta']);

    const reopened = store.selectProject(alphaCanonical);
    expect(reopened.projects.map((entry) => entry.name)).toEqual(['alpha', 'beta']);
    expect(reopened.hiddenProjects).toEqual([]);
    database.close();
  });

  test('closing the workspace root closes the workspace itself', () => {
    const rawRoot = join(tmpdir(), `kory-workspace-${crypto.randomUUID()}`);
    roots.push(rawRoot);
    mkdirSync(join(rawRoot, 'alpha'), { recursive: true });
    const root = canonicalRoot(rawRoot);
    const { database, store } = createStore();
    store.openWorkspace(root);

    const closed = store.closeProject(root);
    expect(closed.workspaceRoot).toBeNull();
    expect(closed.selectedProject).toBeNull();
    expect(closed.projects).toEqual([]);
    expect(new WorkspaceNavigationStore(database).snapshot().workspaceRoot).toBeNull();
    database.close();
  });

  test('closes a project whose folder was deleted after it was selected', () => {
    const rawRoot = join(tmpdir(), `kory-workspace-${crypto.randomUUID()}`);
    roots.push(rawRoot);
    mkdirSync(join(rawRoot, 'alpha'), { recursive: true });
    mkdirSync(join(rawRoot, 'beta'), { recursive: true });
    const root = canonicalRoot(rawRoot);
    const { database, store } = createStore();
    store.openWorkspace(root);
    store.selectProject(join(root, 'alpha'));
    rmSync(join(root, 'alpha'), { recursive: true, force: true });

    // Closing is the only way out of a project the sidebar can still list, so a
    // vanished folder must not make it throw.
    const closed = store.closeProject(join(root, 'alpha'));
    expect(closed.selectedProject).toBeNull();
    expect(closed.unavailableProject).toBeNull();
    expect(closed.workspaceRoot).toBe(root);
    database.close();
  });

  test('treats an empty project path as a no-op and still hides a vanished folder', () => {
    const { database, store } = createStore();
    const before = store.snapshot();

    expect(store.closeProject('').revision).toBe(before.revision);
    // A project the sidebar still lists from its chats can outlive its folder;
    // closing it is the only way to remove that entry.
    const vanished = join(canonicalRoot(tmpdir()), 'never-existed-project');
    expect(store.closeProject(vanished).hiddenProjects).toEqual([vanished]);
    database.close();
  });

  test('still refuses a home or temp directory as a workspace root', () => {
    const { store } = createStore();
    expect(() => store.openWorkspace(homedir())).toThrow('Workspace root is too broad');
    expect(() => store.openWorkspace(tmpdir())).toThrow('Workspace root is too broad');
  });
});
