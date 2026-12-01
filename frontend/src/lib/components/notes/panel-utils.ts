import { resolveNoteAppearanceColorCss } from '@koryphaios/shared';
import { notesStore } from '$lib/stores/notes.svelte';

/** An unsaved note draft held in memory while its project is not loaded. */
export interface StrandedNoteDraft {
  projectPath: string;
  noteId: string;
  noteTitle: string;
  title: string;
  folderPath: string;
  content: string;
  tags: string[];
  pinned: boolean;
  includeInContext: boolean;
  revision: number | null;
}

export function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
}

export function estimateNoteHeight(note: { content?: string; tags?: string[] }): number {
  return 44 + (note.content ? 14 : 0) + ((note.tags?.length ?? 0) > 0 ? 18 : 0);
}

/** Flatten the folder tree into every known path (for folder autocomplete). */
export function collectAllFolderPaths(
  nodes: typeof notesStore.folderTree,
  acc: string[] = [],
): string[] {
  for (const n of nodes) {
    acc.push(n.path);
    collectAllFolderPaths(n.children, acc);
  }
  return acc;
}

/** Registry key for a held in-memory draft: project + note, NUL-separated. */
export function noteDraftKey(projectPath: string, noteId: string): string {
  return `${projectPath}\0${noteId}`;
}

export function folderTint(path: string): string | undefined {
  return resolveNoteAppearanceColorCss(notesStore.folderAppearance(path)?.color);
}

export function tagChipStyle(tag: string): string {
  const tint = resolveNoteAppearanceColorCss(notesStore.tagAppearance(tag)?.color);
  return tint
    ? `background: color-mix(in srgb, ${tint} 16%, var(--color-surface-3)); color: color-mix(in srgb, ${tint} 70%, var(--color-text-primary));`
    : 'background: var(--color-surface-3); color: var(--color-text-secondary);';
}

export const NOTES_AUTOSAVE_OPTIONS = [
  { value: '500', label: '0.5 seconds' },
  { value: '1500', label: '1.5 seconds' },
  { value: '3000', label: '3 seconds' },
  { value: '5000', label: '5 seconds' },
  { value: '10000', label: '10 seconds' },
];
