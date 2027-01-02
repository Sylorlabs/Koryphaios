import { sessionStore } from '$lib/stores/sessions.svelte';
import { projectStore, projectDisplayName } from '$lib/stores/project.svelte';
import { wsStore } from '$lib/stores/websocket.svelte';
import { toastStore } from '$lib/stores/toast.svelte';
import { deviceStore } from '$lib/stores/devices.svelte';
import { preferIdentityTarget } from '$lib/stores/sidebar-identity.svelte';
import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { parseGoalSlashCommand, type GoalActionRequest } from '$lib/utils/goal-actions';
import type { SettingsTab } from '$lib/utils/settings-catalog';
import {
  nativeCommandsStore,
  providerFromModel,
  NATIVE_CLI_PROVIDERS,
  type NativeSlashCommand,
} from '$lib/stores/native-commands.svelte';
import type { ProjectActions } from './project-actions.svelte';
import { isPublicPreview, PUBLIC_PREVIEW_NOTICE } from '$lib/demo-flags';

const PREVIEW_BLOCKED_ACTIONS = new Set([
  'new_project',
  'open_project_file',
  'open_project_folder',
  'open_workspace',
  'new_workspace',
  'new_session',
  'resume_chat',
  'clear_feed',
  'open_pull_request_panel',
  'session_compact',
  'open_time_travel',
  'open_rewind',
  'toggle_terminal',
  'toggle_zen_mode',
  'toggle_agents',
  'toggle_theme',
  'open_settings',
  'open_settings_billing',
  'link_device',
  'toggle_palette',
]);
const PREVIEW_BLOCKED_PREFIXES = [
  'edit_appearance:',
  'open_project_identity:',
  'open_project_folder:',
  'new_project_chat:',
  'open_recent:',
  'select_project:',
  'template_',
];

interface MenuActionsDeps {
  projects: ProjectActions;
  /** Open the settings drawer on a tab/agent section. */
  openSettings: (tab?: SettingsTab, agentSection?: 'permissions') => void;
  toggleZenMode: () => void;
  toggleSidebar: () => void;
  toggleNotes: () => void;
  toggleTerminal: () => void;
  openPullRequestPanel: () => void;
  openThemeQuickMenu: () => void;
  toggleCommandPalette: () => void;
  toggleAgentRail: () => void;
  setShowTimeTravel: (open: boolean) => void;
  /** Open the workflows panel seeded with a task (falls back to the draft). */
  openWorkflows: (task: string) => void;
  composerDraft: () => string;
  focusInput: () => void;
  clickProjectFileInput: () => void;
  insertPromptTemplate: (name: 'prd' | 'bugfix' | 'refactor' | 'ship') => void;
  nativeCommands: () => { label: string; commands: NativeSlashCommand[] } | null;
  activeComposerModel: () => string;
}

/**
 * The command surfaces that route user intent into page state: the menu-bar
 * and palette action bus plus the composer's local `/` commands. Anything
 * that acts on a store directly (sessions, feed, devices) stays here; page
 * chrome toggles arrive as deps.
 */
export function createMenuActions(deps: MenuActionsDeps) {
  function resumePreviousChat() {
    const candidates = projectStore.currentPath
      ? sessionStore.sessionsForProject(projectStore.currentPath)
      : sessionStore.sessions;
    const previous = [...candidates]
      .filter((session) => session.id !== sessionStore.activeSessionId)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (previous) sessionStore.activeSessionId = previous.id;
    else toastStore.info('No previous chat is available for this project');
  }

  async function requestSessionCompact() {
    const sessionId = sessionStore.activeSessionId;
    if (!sessionId) {
      toastStore.error('No active session to compact');
      return;
    }

    const model = deps.activeComposerModel();
    if (!model) {
      toastStore.error('Select a model before compacting');
      return;
    }
    try {
      const response = await apiFetch(apiUrl(`/api/sessions/${sessionId}/compact`), {
        method: 'POST',
        body: JSON.stringify({ model }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.ok === false) throw new Error(data?.error ?? 'Compaction failed');
    } catch (error) {
      toastStore.error(error instanceof Error ? error.message : 'Compaction failed');
    }
  }

  async function handleMenuAction(action: string) {
    if (
      isPublicPreview &&
      (PREVIEW_BLOCKED_ACTIONS.has(action) ||
        PREVIEW_BLOCKED_PREFIXES.some((prefix) => action.startsWith(prefix)))
    ) {
      toastStore.info(PUBLIC_PREVIEW_NOTICE);
      return;
    }
    if (action.startsWith('goal_')) {
      // Goal Mode renders above the chat; the composer bubble handles every
      // non-create action itself. Capture the origin before yielding.
      const sessionId = sessionStore.activeSessionId;
      queueMicrotask(() =>
        window.dispatchEvent(
          new CustomEvent<GoalActionRequest>('kory:goal-action', {
            detail: { action: action as GoalActionRequest['action'], source: 'palette', sessionId },
            cancelable: true,
          }),
        ),
      );
      return;
    }
    switch (action) {
      case 'new_project':
        await deps.projects.requestNewProject();
        break;
      case 'open_project_file':
        deps.clickProjectFileInput();
        break;
      case 'open_project_folder':
        await deps.projects.openProjectFolderPicker();
        break;
      case 'open_workspace': {
        const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
        if (!inTauri) {
          toastStore.error('Workspace folders require the desktop app');
          break;
        }
        deviceStore.openCreator('workspace');
        break;
      }
      case 'new_workspace':
        await deps.projects.requestNewWorkspace();
        break;
      case 'new_session':
        deviceStore.openCreator();
        break;
      case 'resume_chat':
        resumePreviousChat();
        break;
      case 'focus_input':
        deps.focusInput();
        break;
      case 'clear_feed':
        wsStore.clearFeed();
        toastStore.success('Current feed cleared');
        break;
      case 'toggle_agents':
        deps.toggleAgentRail();
        break;
      case 'toggle_notes':
        deps.toggleNotes();
        break;
      case 'toggle_terminal':
        deps.toggleTerminal();
        break;
      case 'open_pull_request_panel':
        deps.openPullRequestPanel();
        break;
      case 'toggle_theme':
        deps.openThemeQuickMenu();
        break;
      case 'session_compact':
        await requestSessionCompact();
        break;
      case 'open_time_travel':
      case 'open_rewind':
        deps.setShowTimeTravel(true);
        break;
      case 'toggle_sidebar':
        deps.toggleSidebar();
        break;
      case 'toggle_zen_mode':
        deps.toggleZenMode();
        break;
      case 'open_settings':
        deps.openSettings();
        break;
      // The per-chat tracked-price popover links straight into the billing
      // section, so Settings has to be requestable with a specific pane.
      case 'open_settings_billing':
        deps.openSettings('billing');
        break;
      case 'link_device':
        deps.openSettings('devices');
        break;
      case 'toggle_palette':
        deps.toggleCommandPalette();
        break;
      case 'template_prd':
        deps.insertPromptTemplate('prd');
        break;
      case 'template_bugfix':
        deps.insertPromptTemplate('bugfix');
        break;
      case 'template_refactor':
        deps.insertPromptTemplate('refactor');
        break;
      case 'template_ship':
        deps.insertPromptTemplate('ship');
        break;
      default:
        if (action.startsWith('edit_appearance:')) {
          preferIdentityTarget(action.slice('edit_appearance:'.length));
          deps.openSettings('project');
        } else if (action.startsWith('open_project_identity:')) {
          await deps.projects.openProjectIdentityFromQuickAction(
            action.slice('open_project_identity:'.length),
          );
        } else if (action.startsWith('open_project_folder:')) {
          await deps.projects.openProjectFolderFromQuickAction(
            action.slice('open_project_folder:'.length),
          );
        } else if (action.startsWith('new_project_chat:')) {
          await deps.projects.createProjectChatFromQuickAction(
            action.slice('new_project_chat:'.length),
          );
        } else if (action.startsWith('open_recent:')) {
          await deps.projects.openRecentProject(action.slice('open_recent:'.length));
        } else if (action.startsWith('select_project:')) {
          await deps.projects.selectProject(action.slice('select_project:'.length));
        }
        break;
    }
  }

  async function handleSlashCommand(command: string): Promise<boolean> {
    const parts = command.trim().slice(1).split(/\s+/).filter(Boolean);
    const root = parts[0]?.toLowerCase();

    if (!root) return false;

    if (root === 'help') {
      toastStore.info(
        'Commands: /new, /resume, /compact, /rewind, /activity, /workflow, /goal, /checklist, /clear, /settings, /theme, /sidebar, /zen',
      );
      return true;
    }

    if (root === 'new') {
      deviceStore.openCreator();
      return true;
    }

    if (root === 'resume') {
      resumePreviousChat();
      return true;
    }

    if (root === 'compact') {
      await requestSessionCompact();
      return true;
    }

    if (['rewind', 'time-travel', 'timetravel'].includes(root)) {
      if (parts.length > 1) toastStore.error('Usage: /rewind');
      else deps.setShowTimeTravel(true);
      return true;
    }

    if (root === 'clear') {
      wsStore.clearFeed();
      toastStore.success('Current feed cleared');
      return true;
    }

    if (root === 'computer-use') {
      if (parts.length > 2) {
        toastStore.error('Usage: /computer-use [status]');
        return true;
      }
      if (parts[1] === 'status') {
        try {
          const response = await apiFetch(apiUrl('/api/v1/computer-use/status'));
          const payload = (await response.json()) as {
            ok?: boolean;
            data?: {
              platform?: string;
              available?: boolean;
              capabilities?: string[];
              limitations?: string[];
            };
            error?: string;
          };
          if (!response.ok || !payload.ok || !payload.data)
            throw new Error(payload.error || 'Computer-use status unavailable');
          const state = payload.data.available ? 'available' : 'unavailable';
          toastStore.info(
            `${payload.data.platform ?? 'host'}: ${state}. Capabilities: ${(payload.data.capabilities ?? []).join(', ') || 'none'}. ${(payload.data.limitations ?? [])[0] ?? ''}`,
          );
        } catch (error) {
          toastStore.error(
            error instanceof Error ? error.message : 'Computer-use status unavailable',
          );
        }
        return true;
      }
      deps.openSettings('agent', 'permissions');
      return true;
    }

    if (root === 'settings') {
      deps.openSettings();
      return true;
    }

    if (root === 'theme') {
      deps.openThemeQuickMenu();
      return true;
    }

    if (root === 'sidebar') {
      deps.toggleSidebar();
      return true;
    }

    if (root === 'zen') {
      await handleMenuAction('toggle_zen_mode');
      return true;
    }

    if (root === 'activity' || root === 'agents') {
      if (parts.length > 1) {
        toastStore.error('Usage: /agents');
      } else {
        deps.toggleAgentRail();
      }
      return true;
    }

    if (root === 'goal') {
      // Goal creation and goal detail both happen above the chat; the composer
      // bubble is the single Goal Mode surface.
      const request = {
        ...parseGoalSlashCommand(parts.slice(1)),
        sessionId: sessionStore.activeSessionId,
      };
      queueMicrotask(() =>
        window.dispatchEvent(
          new CustomEvent<GoalActionRequest>('kory:goal-action', {
            detail: request,
            cancelable: true,
          }),
        ),
      );
      return true;
    }

    if (root === 'checklist' || root === 'checklists') {
      // The docked list lives in the composer, so hand the request over the same
      // way /goal does instead of reaching into another component's state.
      const title = parts.slice(1).join(' ').trim();
      const sessionId = sessionStore.activeSessionId;
      queueMicrotask(() =>
        window.dispatchEvent(
          new CustomEvent<{ title: string; sessionId: string }>('kory:checklist-action', {
            detail: { title, sessionId },
            cancelable: true,
          }),
        ),
      );
      return true;
    }

    if (root === 'workflow' || root === 'workflows') {
      deps.openWorkflows(parts.slice(1).join(' ') || deps.composerDraft());
      return true;
    }

    // Native CLI provider /command (e.g. Claude Code's /status, Devin's
    // /models): dispatch to the backend, which runs a real headless
    // equivalent (or surfaces an attributed note) and streams the reply back
    // as a native.command event labeled with the provider's name.
    const model = deps.activeComposerModel();
    const provider = providerFromModel(model);
    const native = deps.nativeCommands();
    if (provider && NATIVE_CLI_PROVIDERS.has(provider) && native) {
      const match = native.commands.find(
        (c) => c.command === root || (c.aliases?.includes(root) ?? false),
      );
      if (match) {
        const sid = sessionStore.activeSessionId;
        if (sid) {
          void nativeCommandsStore.run(sid, command, model || undefined);
        }
        return true;
      }
    }

    // Unknown slash input: fall through and send it to the model as a
    // regular message. Other harnesses (Claude Code, etc.) treat unknown
    // /-prefixed text as normal user input, not commands — paths like
    // /home/user/project should reach the model, not error out.
    return false;
  }

  return {
    resumePreviousChat,
    requestSessionCompact,
    handleMenuAction,
    handleSlashCommand,
  };
}

export type MenuActions = ReturnType<typeof createMenuActions>;
