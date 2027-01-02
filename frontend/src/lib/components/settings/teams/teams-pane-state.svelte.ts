/**
 * Team-access settings pane state — the feature state that used to live in
 * `SettingsDrawer.svelte`. Module singleton so a half-filled join/host form and
 * the sidebar-shortcut preference survive closing and reopening the drawer.
 */

import { invoke } from '@tauri-apps/api/core';
import { projectStore } from '$lib/stores/project.svelte';
import { providersStore } from '$lib/stores/providers.svelte';
import { collaborationStore } from '$lib/stores/collaboration.svelte';
import { toastStore } from '$lib/stores/toast.svelte';
import { exactFreebuffEffortLadder } from '$lib/utils/freebuff-reasoning-label';

function createTeamsPaneState() {
  let teamJoinCode = $state('');
  let teamGuestName = $state('');
  let teamHostName = $state('');
  let hostWorkspacePaths = $state<string[]>(
    projectStore.currentPath ? [projectStore.currentPath] : [],
  );
  let hostPathsInitializedFor = $state<string | null>(projectStore.currentPath);

  const teamModels = $derived.by(() => {
    const verifiedProviders = providersStore.statusList
      .filter((provider) => provider.enabled && provider.connectionState === 'verified');
    // Only exact catalog IDs enter the display lookup, across all verified rows.
    // Keep the existing access-policy model and effort lists below unchanged.
    const labelRows = verifiedProviders
      .filter((provider) => provider.name === 'freebuff')
      .flatMap((provider) => (provider.allAvailableModels ?? []).map((def) => ({
        provider: provider.name,
        model: def.id,
        accountId: def.accountId,
        reasoningLevels: def.reasoningLevels,
      })));
    return verifiedProviders.flatMap((provider) =>
        (provider.selectedModels?.length ? provider.selectedModels : provider.models).map(
          (model) => ({
            id: `${provider.name}:${model}`,
            provider: providersStore.getProviderDisplayLabel(provider.name),
            model,
            providerKey: provider.name,
            freebuffReasoningLevels: exactFreebuffEffortLadder(provider.name, model, labelRows),
            reasoningLevels:
              provider.allAvailableModels?.find(
                (def) => def.id === model || def.apiModelId === model,
              )?.reasoningLevels ?? [],
          }),
        ),
      )
      .filter((item, index, all) => all.findIndex((other) => other.id === item.id) === index);
  });

  const TEAM_UI_PREFERENCES_STORAGE_KEY = 'koryphaios-team-ui-preferences-v1';
  let showTeamSidebarShortcut = $state(false);

  function loadTeamUiPreferences() {
    if (typeof localStorage === 'undefined') return;
    try {
      const parsed = JSON.parse(localStorage.getItem(TEAM_UI_PREFERENCES_STORAGE_KEY) ?? '{}') as {
        showTeamSidebarShortcut?: boolean;
      };
      showTeamSidebarShortcut = parsed.showTeamSidebarShortcut === true;
    } catch {
      showTeamSidebarShortcut = false;
    }
  }

  function toggleTeamSidebarShortcut() {
    showTeamSidebarShortcut = !showTeamSidebarShortcut;
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(
        TEAM_UI_PREFERENCES_STORAGE_KEY,
        JSON.stringify({ showTeamSidebarShortcut }),
      );
    }
    window.dispatchEvent(new CustomEvent('kory:team-ui-preferences-changed'));
  }

  function updateHostWorkspacePath(index: number, value: string) {
    hostWorkspacePaths = hostWorkspacePaths.map((path, i) => (i === index ? value : path));
  }

  function removeHostWorkspacePath(index: number) {
    hostWorkspacePaths = hostWorkspacePaths.filter((_, i) => i !== index);
  }

  async function addHostWorkspacePath() {
    try {
      const selected = await invoke<string | null>('select_folder_dialog');
      if (!selected || hostWorkspacePaths.includes(selected)) return;
      hostWorkspacePaths = [...hostWorkspacePaths, selected];
    } catch (error) {
      toastStore.error(error instanceof Error ? error.message : 'Could not open folder picker');
    }
  }

  async function startHosting() {
    const paths = [...new Set(hostWorkspacePaths.map((path) => path.trim()).filter(Boolean))];
    if (!paths.length) {
      toastStore.error('Add at least one workspace path before hosting');
      return;
    }
    await collaborationStore.hostSession(paths, teamHostName.trim() || 'Host');
  }

  // Was `onMount` in the drawer: load once per app lifetime from localStorage.
  loadTeamUiPreferences();

  return {
    get teamJoinCode() {
      return teamJoinCode;
    },
    set teamJoinCode(value) {
      teamJoinCode = value;
    },
    get teamGuestName() {
      return teamGuestName;
    },
    set teamGuestName(value) {
      teamGuestName = value;
    },
    get teamHostName() {
      return teamHostName;
    },
    set teamHostName(value) {
      teamHostName = value;
    },
    get hostWorkspacePaths() {
      return hostWorkspacePaths;
    },
    set hostWorkspacePaths(value) {
      hostWorkspacePaths = value;
    },
    get hostPathsInitializedFor() {
      return hostPathsInitializedFor;
    },
    set hostPathsInitializedFor(value) {
      hostPathsInitializedFor = value;
    },
    get showTeamSidebarShortcut() {
      return showTeamSidebarShortcut;
    },
    set showTeamSidebarShortcut(value) {
      showTeamSidebarShortcut = value;
    },
    get teamModels() {
      return teamModels;
    },
    updateHostWorkspacePath,
    removeHostWorkspacePath,
    addHostWorkspacePath,
    startHosting,
    loadTeamUiPreferences,
    toggleTeamSidebarShortcut,
  };
}

export const teamsPane = createTeamsPaneState();
