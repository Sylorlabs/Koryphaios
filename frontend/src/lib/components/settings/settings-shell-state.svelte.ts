/**
 * Shared Settings drawer shell state: the active section, the navigation
 * search query, and which panes have been mounted at least once.
 *
 * This lives outside `SettingsDrawer.svelte` so feature panes (for example the
 * provider icon context menu's "Provider settings" action) can change the
 * active section without a prop chain back to the drawer.
 */

import {
  settingsDestination,
  type SettingsTab,
  type SettingsPrimaryTab,
  type DeviceSettingsView,
  type ProviderSettingsView,
} from '$lib/utils/settings-catalog';

const SETTINGS_PANE_STORAGE_KEY = 'koryphaios-settings-last-pane';

export function readSavedSettingsTab(): string | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    return localStorage.getItem(SETTINGS_PANE_STORAGE_KEY);
  } catch {
    return null;
  }
}

function createSettingsShellState() {
  let activeTab = $state<SettingsPrimaryTab>('providers');
  let devicesView = $state<DeviceSettingsView>('linked');
  let providersView = $state<ProviderSettingsView>('catalog');
  let search = $state('');
  // Mirrored from the drawer's `open` prop so feature state modules (which are
  // not components and cannot see props) can gate work the way the old
  // drawer-level effects did.
  let open = $state(false);
  // Panes mount the first time they are opened and stay mounted afterwards.
  // Mounting every tab at once made opening Settings build all of its markup
  // and fire the Voice/Images/Video/MCP requests before the user looked at
  // any of them, which is what made the drawer feel slow to load.
  let visitedTabs = $state<Set<SettingsPrimaryTab>>(new Set());

  function selectTab(tab: SettingsTab) {
    const destination = settingsDestination(tab);
    activeTab = destination.tab;
    if (destination.deviceView) devicesView = destination.deviceView;
    if (destination.providerView) providersView = destination.providerView;
    // The previous route IDs remain valid persistent destinations. This also
    // preserves the exact nested choice across close/reopen and app reload.
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(SETTINGS_PANE_STORAGE_KEY, tab);
      } catch {}
    }
  }

  return {
    get activeTab() {
      return activeTab;
    },
    get search() {
      return search;
    },
    get visitedTabs() {
      return visitedTabs;
    },
    get skillsVisited() {
      return visitedTabs.has('skills');
    },
    get drawerOpen() {
      return open;
    },
    setOpen(value: boolean) {
      open = value;
    },
    get devicesView() {
      return devicesView;
    },
    get providersView() {
      return providersView;
    },
    selectTab,
    selectNavigationTab(tab: SettingsTab) {
      // Sidebar revisits remember the user's nested choice; contextual deep
      // links intentionally select the explicit destination instead.
      if (tab === 'devices') {
        selectTab(devicesView === 'compute' ? 'compute' : 'devices');
        return;
      }
      if (tab === 'providers') {
        selectTab(providersView === 'acp' ? 'agents' : 'providers');
        return;
      }
      selectTab(tab);
    },
    selectDevicesView(view: DeviceSettingsView) {
      selectTab(view === 'compute' ? 'compute' : 'devices');
    },
    selectProvidersView(view: ProviderSettingsView) {
      selectTab(view === 'acp' ? 'agents' : 'providers');
    },
    clearSearch() {
      search = '';
    },
    setSearch(value: string) {
      search = value;
    },
    markTabVisited(tab: SettingsPrimaryTab) {
      if (visitedTabs.has(tab)) return;
      visitedTabs = new Set(visitedTabs).add(tab);
    },
    resetVisitedTabs() {
      visitedTabs = new Set();
    },
  };
}

export const settingsShell = createSettingsShellState();
