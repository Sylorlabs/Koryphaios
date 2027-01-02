import { invoke } from '@tauri-apps/api/core';
import { sessionStore } from '$lib/stores/sessions.svelte';
import { projectStore, projectDisplayName } from '$lib/stores/project.svelte';
import type { WorkspaceNavigationSnapshot } from '$lib/stores/project.svelte';
import { sameProjectPath } from '$lib/utils/project-path';
import { toastStore } from '$lib/stores/toast.svelte';
import { deviceStore } from '$lib/stores/devices.svelte';
import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import {
  type RecentProject,
  pruneRecentProjects,
  pathExists,
  addRecentProject,
  removeRecentProject,
  buildNewProjectTemplate,
  createProjectSession,
  readProjectFile,
  readProjectFolder,
} from '$lib/utils/projectManager';
import type { SettingsTab } from '$lib/utils/settings-catalog';

interface ProjectActionsDeps {
  /** Public sample project creation is unsupported. */
  publicPreview?: boolean;
  /** Workspace controller: authoritative project/workspace selection. */
  selectAuthoritativeProject: (path: string) => Promise<boolean>;
  reconcileWorkspaceSnapshot: (snapshot: WorkspaceNavigationSnapshot) => void;
  setLastReconciledSessionId: (sessionId: string) => void;
  refreshComposerFileMentions: () => void;
  setCurrentProjectContent: (text: string) => void;
  focusInput: () => void;
  /** Browser fallback: click the hidden folder input. */
  clickProjectFolderInput: () => void;
  /** Open the settings drawer on a tab (project identity quick action). */
  openSettings: (tab: SettingsTab) => void;
}

/**
 * Project/workspace lifecycle actions for the main page: open a folder as a
 * project, import a file/folder as a project brief, the recent-projects list,
 * the themed new-project/new-workspace name dialogs, workspace opens, and the
 * workspace quick actions. Owns the dialog state they drive.
 */
export function createProjectActions(deps: ProjectActionsDeps) {
  let recent = $state<RecentProject[]>([]);
  // Themed replacements for the old native prompt() when naming a new
  // project or workspace folder.
  let newProjectPrompt = $state<{ parentPath: string } | null>(null);
  let newProjectNameInput = $state('New Project');
  let newWorkspacePrompt = $state<{ parentPath: string } | null>(null);
  let newWorkspaceNameInput = $state('New Workspace');

  async function readFolderFromTauri(folderPath: string): Promise<{
    title: string;
    text: string;
    folderName: string;
    fileCount: number;
    path: string;
  } | null> {
    try {
      const result = await invoke<{
        folder_name: string;
        files: Array<{ path: string; content?: string }>;
      }>('read_folder_contents', {
        folderPath,
      });

      const MAX_TOTAL_CHARS = 16000;
      let total = 0;
      const parts: string[] = [];

      for (const file of result.files) {
        if (total >= MAX_TOTAL_CHARS) break;
        if (file.content) {
          const slice =
            file.content.length + total > MAX_TOTAL_CHARS
              ? file.content.slice(0, MAX_TOTAL_CHARS - total)
              : file.content;
          total += slice.length;
          parts.push(`--- ${file.path} ---\n${slice}`);
        }
      }

      const fileList = result.files.map((f) => f.path).join('\n');
      if (fileList && total < MAX_TOTAL_CHARS) {
        const remaining = MAX_TOTAL_CHARS - total;
        const listSlice =
          fileList.length > remaining
            ? fileList.slice(0, remaining) + '\n... (truncated)'
            : fileList;
        parts.push(`\n--- File List ---\n${listSlice}`);
      }

      const text = parts.join('\n\n');
      const title = `Project: ${result.folder_name}`.slice(0, 64);

      return {
        title,
        text,
        folderName: result.folder_name,
        fileCount: result.files.length,
        path: folderPath,
      };
    } catch (error) {
      console.error('Failed to read folder:', error);
      return null;
    }
  }

  /**
   * Resume the most recent session for `path`, or create a fresh one.
   * Returns the session id that is now active.
   */
  async function resumeOrCreateSession(path: string): Promise<string | null> {
    // Make sure the session list is fresh from the DB so we can search it.
    await sessionStore.fetchSessions();
    const existing = sessionStore.sessionsForProject(path);
    if (existing.length > 0) {
      // Resume the most-recently-updated session for this project.
      const latest = existing.reduce((a, b) => (a.updatedAt >= b.updatedAt ? a : b));
      sessionStore.activeSessionId = latest.id;
      return latest.id;
    }
    // No prior chats for this project — start a new one scoped to it. An
    // unscoped session here would trip the session reconciler into
    // deselecting the project the user just chose.
    return sessionStore.createSession({ workingDirectory: path });
  }

  /** Open a folder as a project. User explicitly selected this project
   *  → always start a fresh chat (launch resume is handled separately). */
  async function openProjectAtPath(
    path: string,
    fresh: { title: string; text: string; fileName?: string },
  ) {
    if (!(await deps.selectAuthoritativeProject(path))) return;
    const newId = await sessionStore.createSession({ workingDirectory: path });
    if (newId) {
      void sessionStore.renameSession(newId, fresh.title);
      recent = addRecentProject(recent, {
        title: fresh.title,
        content: fresh.text,
        source: 'file',
        fileName: fresh.fileName,
        path,
      });
      deps.setCurrentProjectContent(fresh.text);
      deps.refreshComposerFileMentions();
      toastStore.success(`Opened ${projectDisplayName(path)} — new chat`);
    }
  }

  async function createProjectFromText(
    title: string,
    text: string,
    options?: { source?: RecentProject['source']; fileName?: string; path?: string },
  ) {
    const sessionId = await createProjectSession(title, text);
    if (!sessionId) return;

    recent = addRecentProject(recent, {
      title,
      content: text,
      source: options?.source ?? 'new',
      fileName: options?.fileName,
      path: options?.path,
    });
    deps.setCurrentProjectContent(text);
    deps.refreshComposerFileMentions();
    deps.focusInput();
  }

  async function handleProjectFileSelected(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    try {
      const result = await readProjectFile(file);
      if (!result) {
        toastStore.error('Failed to read selected project file');
        return;
      }
      await createProjectFromText(result.title, result.text, {
        source: 'file',
        fileName: result.fileName,
      });
      if (result.truncated) {
        toastStore.warning('Large file imported; content was truncated for context size');
      } else {
        toastStore.success(`Imported ${file.name} into a new project`);
      }
    } catch (err: unknown) {
      console.warn(
        'Failed to read selected project file:',
        err instanceof Error ? err.message : String(err),
      );
      toastStore.error('Failed to read selected project file');
    } finally {
      input.value = '';
    }
  }

  async function handleProjectFolderSelected(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const files = input.files;
    if (!files?.length) return;

    try {
      const result = await readProjectFolder(files);
      if (!result) {
        toastStore.error('Failed to open project from folder');
        return;
      }
      await createProjectFromText(result.title, result.text, {
        source: 'file',
        fileName: result.folderName,
        path: result.folderName,
      });
      toastStore.success(
        `Opened project from folder: ${result.folderName} (${result.fileCount} files)`,
      );
    } catch (err: unknown) {
      console.warn(
        'Failed to open project from folder:',
        err instanceof Error ? err.message : String(err),
      );
      toastStore.error('Failed to open project from folder');
    } finally {
      input.value = '';
    }
  }

  function removeRecentProjectEntry(id: string) {
    recent = removeRecentProject(recent, id);
  }

  async function openRecentProject(id: string) {
    const found = recent.find((p) => p.id === id);
    if (!found) {
      toastStore.error('Recent project not found');
      return;
    }

    // Recent entries with a real absolute path get full project scoping
    // (resume that folder's chats or start fresh); text-only briefs keep the
    // legacy behavior. (Web folder picks store a bare folder name, not a path.)
    if (found.path && (/^\//.test(found.path) || /^[A-Za-z]:[/\\]/.test(found.path))) {
      // Re-check existence at click time — the folder may have been deleted
      // after the list was loaded.
      const exists = await pathExists(found.path);
      if (!exists) {
        toastStore.error('Project folder no longer exists');
        recent = await pruneRecentProjects(recent);
        return;
      }
      await openProjectAtPath(found.path, {
        title: found.title,
        text: found.content,
        fileName: found.fileName,
      });
      return;
    }

    await createProjectFromText(found.title, found.content, {
      source: found.source,
      fileName: found.fileName,
    });
    toastStore.success(`Opened recent project: ${found.title}`);
  }

  async function confirmNewProjectName() {
    const pending = newProjectPrompt;
    const projectName = newProjectNameInput.trim();
    if (!pending || !projectName) return;
    newProjectPrompt = null;
    try {
      const projectPath = await invoke<string>('create_project_folder', {
        parentPath: pending.parentPath,
        projectName,
      });
      toastStore.success(`Created project folder: ${projectPath}`);
      // Brand-new folder → scope future chats to it and start fresh.
      if (await deps.selectAuthoritativeProject(projectPath)) {
        await createProjectFromText(projectName, buildNewProjectTemplate(), {
          source: 'new',
          path: projectPath,
        });
      }
    } catch (error) {
      toastStore.error(String(error));
    }
  }

  async function openWorkspaceAtPath(selectedPath: string) {
    const response = await apiFetch(apiUrl('/api/workspace/open'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ root: selectedPath }),
    });
    const body = (await response.json()) as {
      ok?: boolean;
      data?: WorkspaceNavigationSnapshot;
      error?: string;
    };
    if (!response.ok || !body.ok || !body.data) {
      toastStore.error(body.error || 'Workspace folder is unavailable');
      return false;
    }
    deps.reconcileWorkspaceSnapshot(body.data);
    deps.setLastReconciledSessionId('');
    sessionStore.activeSessionId = '';
    toastStore.success(
      `Opened workspace ${projectDisplayName(selectedPath)} with ${body.data.projects.length} project folders — choose a project to start chatting`,
    );
    return true;
  }

  async function handleNativeFolderSelected(selectedPath: string, mode: 'project' | 'workspace') {
    try {
      if (mode === 'workspace') await openWorkspaceAtPath(selectedPath);
      else await openProjectFolderAtPath(selectedPath);
    } catch (error) {
      toastStore.error(String(error));
    }
  }

  async function confirmNewWorkspaceName() {
    const pending = newWorkspacePrompt;
    const workspaceName = newWorkspaceNameInput.trim();
    if (!pending || !workspaceName) return;
    newWorkspacePrompt = null;
    try {
      const workspacePath = await invoke<string>('create_project_folder', {
        parentPath: pending.parentPath,
        projectName: workspaceName,
      });
      await openWorkspaceAtPath(workspacePath);
    } catch (error) {
      toastStore.error(String(error));
    }
  }

  async function openProjectFolderAtPath(selectedPath: string) {
    const result = await readFolderFromTauri(selectedPath);
    if (!result) {
      toastStore.error('Failed to open folder');
      return;
    }

    await openProjectAtPath(selectedPath, {
      title: result.title,
      text: result.text,
      fileName: result.folderName,
    });
  }

  /** Folder picker for "choose the folder you work in" (sidebar "+" and menu). */
  function openProjectFolderPicker() {
    const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

    if (!inTauri) {
      deps.clickProjectFolderInput();
      return;
    }

    deviceStore.openCreator('project');
  }

  /** Menu action `new_project`: inside a workspace new projects default to
   *  the workspace folder; otherwise a native folder dialog picks the parent. */
  async function requestNewProject() {
    if (deps.publicPreview) {
      toastStore.info('Project creation is unavailable in the public preview.');
      return;
    }
    const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

    if (!inTauri) {
      await createProjectFromText(
        `New Project ${new Date().toLocaleDateString()}`,
        buildNewProjectTemplate(),
        { source: 'new' },
      );
      return;
    }

    try {
      const selectedPath =
        projectStore.workspaceRoot ?? (await invoke<string | null>('select_folder_dialog'));
      if (!selectedPath) return;

      // Themed dialog (not a native prompt()) — see newProjectPrompt modal.
      newProjectNameInput = 'New Project';
      newProjectPrompt = { parentPath: selectedPath };
    } catch (error) {
      toastStore.error(String(error));
    }
  }

  /** Menu action `new_workspace`: desktop only; prompts for a folder name. */
  async function requestNewWorkspace() {
    const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
    if (!inTauri) {
      toastStore.error('Workspace folders require the desktop app');
      return;
    }
    try {
      const parentPath = await invoke<string | null>('select_folder_dialog');
      if (!parentPath) return;
      newWorkspaceNameInput = 'New Workspace';
      newWorkspacePrompt = { parentPath };
    } catch (error) {
      toastStore.error(String(error));
    }
  }

  async function selectProjectForQuickAction(path: string): Promise<boolean> {
    if (sameProjectPath(path, projectStore.currentPath)) return true;
    const selected = await deps.selectAuthoritativeProject(path);
    if (!selected) {
      toastStore.error('That project is no longer available. Refresh the workspace and try again.');
    }
    return selected;
  }

  async function openProjectIdentityFromQuickAction(encodedPath: string) {
    const path = decodeURIComponent(encodedPath);
    if (!(await selectProjectForQuickAction(path))) return;
    deps.openSettings('project');
  }

  async function openProjectFolderFromQuickAction(encodedPath: string) {
    const path = decodeURIComponent(encodedPath);
    if (!(await selectProjectForQuickAction(path))) return;
    toastStore.success(`Opened ${projectDisplayName(path)}`);
  }

  async function createProjectChatFromQuickAction(encodedPath: string) {
    const path = decodeURIComponent(encodedPath);
    if (!(await selectProjectForQuickAction(path))) return;
    const newId = await sessionStore.createSession({ workingDirectory: path });
    if (newId) toastStore.success(`New chat in ${projectDisplayName(path)}`);
  }

  async function selectProject(encodedPath: string) {
    const path = decodeURIComponent(encodedPath);
    if (await deps.selectAuthoritativeProject(path)) {
      const newId = await sessionStore.createSession({ workingDirectory: path });
      if (newId) toastStore.success(`Opened ${projectDisplayName(path)} — new chat`);
    }
  }

  return {
    get recent() {
      return recent;
    },
    set recent(next: RecentProject[]) {
      recent = next;
    },
    get newProjectPrompt() {
      return newProjectPrompt;
    },
    set newProjectPrompt(next: { parentPath: string } | null) {
      newProjectPrompt = next;
    },
    get newProjectNameInput() {
      return newProjectNameInput;
    },
    set newProjectNameInput(next: string) {
      newProjectNameInput = next;
    },
    get newWorkspacePrompt() {
      return newWorkspacePrompt;
    },
    set newWorkspacePrompt(next: { parentPath: string } | null) {
      newWorkspacePrompt = next;
    },
    get newWorkspaceNameInput() {
      return newWorkspaceNameInput;
    },
    set newWorkspaceNameInput(next: string) {
      newWorkspaceNameInput = next;
    },
    resumeOrCreateSession,
    openProjectAtPath,
    createProjectFromText,
    handleProjectFileSelected,
    handleProjectFolderSelected,
    removeRecentProjectEntry,
    openRecentProject,
    confirmNewProjectName,
    openWorkspaceAtPath,
    handleNativeFolderSelected,
    confirmNewWorkspaceName,
    openProjectFolderAtPath,
    openProjectFolderPicker,
    requestNewProject,
    requestNewWorkspace,
    openProjectIdentityFromQuickAction,
    openProjectFolderFromQuickAction,
    createProjectChatFromQuickAction,
    selectProject,
  };
}

export type ProjectActions = ReturnType<typeof createProjectActions>;
