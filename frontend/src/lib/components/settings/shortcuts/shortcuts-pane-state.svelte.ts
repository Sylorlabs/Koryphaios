/**
 * Keyboard-shortcut recorder state — the feature state that used to live in
 * `SettingsDrawer.svelte`. Module singleton so an in-progress capture survives
 * the drawer's mount boundary, matching the previous drawer-level fields.
 */

import {
  shortcutKeyForRecording,
  shortcutModifierKeysForRecording,
  shortcutStore,
} from '$lib/stores/shortcuts.svelte';
import { toastStore } from '$lib/stores/toast.svelte';

function createShortcutsPaneState() {
  let editingShortcutId = $state<string | null>(null);
  let capturedKeys = $state<string[]>([]);

  function startEditShortcut(id: string) {
    editingShortcutId = id;
    capturedKeys = [];
  }
  function commitCapturedShortcut(keys: string[]) {
    const shortcuts = shortcutStore.list;
    const idx = shortcuts.findIndex((s) => s.id === editingShortcutId);
    if (idx >= 0) {
      shortcuts[idx] = { ...shortcuts[idx], keys };
      shortcutStore.list = [...shortcuts];
      shortcutStore.save();
    }
    editingShortcutId = null;
    capturedKeys = [];
  }
  function handleShortcutKeydown(e: KeyboardEvent) {
    if (!editingShortcutId) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const keys: string[] = [];
    // A single platform modifier is recorded as 'Mod' so the binding follows
    // the platform: capturing ⌘ on a Mac should still mean Ctrl elsewhere.
    keys.push(...shortcutModifierKeysForRecording(e));
    if (e.shiftKey) keys.push('Shift');
    if (e.altKey) keys.push('Alt');
    const key = shortcutKeyForRecording(e);
    if (!['Control', 'Shift', 'Alt', 'Meta'].includes(key))
      keys.push(key.length === 1 ? key.toUpperCase() : key);
    if (keys.length === 0) return;
    capturedKeys = keys;
    if (!['Control', 'Shift', 'Alt', 'Meta'].includes(key)) commitCapturedShortcut(keys);
  }
  function resetShortcuts() {
    shortcutStore.reset();
    shortcutStore.save();
    toastStore.info('Shortcuts reset');
  }

  return {
    get editingShortcutId() {
      return editingShortcutId;
    },
    set editingShortcutId(value) {
      editingShortcutId = value;
    },
    get capturedKeys() {
      return capturedKeys;
    },
    set capturedKeys(value) {
      capturedKeys = value;
    },
    startEditShortcut,
    commitCapturedShortcut,
    handleShortcutKeydown,
    resetShortcuts,
  };
}

export const shortcutsPane = createShortcutsPaneState();
