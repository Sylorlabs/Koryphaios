/**
 * Shared Settings drawer shell state: the active section, the navigation
 * search query, and which panes have been mounted at least once.
 *
 * This lives outside `SettingsDrawer.svelte` so feature panes (for example the
 * provider icon context menu's "Provider settings" action) can change the
 * active section without a prop chain back to the drawer.
 */

import type { SettingsTab } from '$lib/utils/settings-catalog';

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
  let activeTab = $state<SettingsTab>('providers');
  let search = $state('');
  // Mirrored from the drawer's `open` prop so feature state modules (which are
  // not components and cannot see props) can gate work the way the old
  // drawer-level effects did.
  let open = $state(false);
  // Panes mount the first time they are opened and stay mounted afterwards.
  // Mounting every tab at once made opening Settings build all of its markup
  // and fire the Voice/Images/Video/MCP requests before the user looked at
  // any of them, which is what made the drawer feel slow to load.
  let visitedTabs = $state<Set<SettingsTab>>(new Set());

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
    selectTab(tab: SettingsTab) {
      activeTab = tab;
      if (typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem(SETTINGS_PANE_STORAGE_KEY, tab);
        } catch {
          // A blocked storage API must not make Settings navigation unusable.
        }
      }
    },
    clearSearch() {
      search = '';
    },
    setSearch(value: string) {
      search = value;
    },
    markTabVisited(tab: SettingsTab) {
      if (visitedTabs.has(tab)) return;
      visitedTabs = new Set(visitedTabs).add(tab);
    },
    resetVisitedTabs() {
      visitedTabs = new Set();
    },
  };
}

export const settingsShell = createSettingsShellState();
