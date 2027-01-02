<script lang="ts">
  import { onDestroy } from 'svelte';
  import Search from 'lucide-svelte/icons/search';
  import Plus from 'lucide-svelte/icons/plus';
  import StickyNote from 'lucide-svelte/icons/sticky-note';
  import Share2 from 'lucide-svelte/icons/share-2';
  import Folder from 'lucide-svelte/icons/folder';
  import FolderOpen from 'lucide-svelte/icons/folder-open';
  import Pin from 'lucide-svelte/icons/pin';
  import FileText from 'lucide-svelte/icons/file-text';
  import Download from 'lucide-svelte/icons/download';
  import ArchiveRestore from 'lucide-svelte/icons/archive-restore';
  import Tag from 'lucide-svelte/icons/tag';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import LoaderCircle from 'lucide-svelte/icons/loader-circle';
  import Settings from 'lucide-svelte/icons/settings';
  import Upload from 'lucide-svelte/icons/upload';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import { notesStore } from '$lib/stores/notes.svelte';
  import { projectStore } from '$lib/stores/project.svelte';
  import { formatShortcut } from '$lib/utils/platform';
  import { notePreviewText } from '$lib/utils/note-preview';
  import NoteIcon from '../NoteIcon.svelte';
  import VirtualList from '../VirtualList.svelte';
  import type { NoteAppearanceTarget } from '../NoteAppearanceEditor.svelte';
  import { estimateNoteHeight, folderTint, tagChipStyle } from './panel-utils';

  interface Props {
    /** Below the narrow breakpoint the list becomes a slide-over overlay. */
    isNarrow: boolean;
    fillWidth?: boolean;
    /** Whether the overlay is open (narrow mode only). */
    visible: boolean;
    /** Notes-policy gear button; the panel focuses it after the pane closes. */
    settingsTriggerEl?: HTMLButtonElement;
    showEditorSettings: boolean;
    vaultRestoreComponentLoading: boolean;
    onCreateNote: () => void;
    onOpenNote: (noteId: string) => void;
    onOpenTrash: () => void;
    onOpenQuickSwitcher: () => void;
    onOpenVaultRestore: () => void;
    onImportFile: (event: Event) => void;
    onToggleSettings: () => void;
    onOpenGraph: () => void;
    onAppearanceEdit: (event: MouseEvent, target: NoteAppearanceTarget) => void;
  }

  let {
    isNarrow,
    fillWidth = false,
    visible,
    settingsTriggerEl = $bindable(undefined),
    showEditorSettings,
    vaultRestoreComponentLoading,
    onCreateNote,
    onOpenNote,
    onOpenTrash,
    onOpenQuickSwitcher,
    onOpenVaultRestore,
    onImportFile,
    onToggleSettings,
    onOpenGraph,
    onAppearanceEdit,
  }: Props = $props();

  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let searchInput = $state('');
  let searchQuery = $state('');
  let expandedFolders = $state<Set<string>>(new Set(['/']));
  let importInputEl = $state<HTMLInputElement | undefined>(undefined);
  let filteredNotes = $derived(notesStore.visibleNotes);

  onDestroy(() => {
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
  });

  function toggleFolder(path: string) {
    if (expandedFolders.has(path)) {
      expandedFolders.delete(path);
    } else {
      expandedFolders.add(path);
    }
    expandedFolders = new Set(expandedFolders);
  }
</script>

<!-- ── Left sidebar ──────────────────────────────────────────────────────── -->
<aside
  class="border-r flex flex-col min-h-0 {isNarrow
    ? 'absolute inset-y-0 left-0 z-30 w-full' + (fillWidth ? '' : ' max-w-xs shadow-2xl')
    : 'shrink-0'} {isNarrow && !visible ? 'hidden' : ''}"
  style="{isNarrow
    ? ''
    : 'width: 280px;'} border-color: var(--color-border); background: var(--color-surface-1);"
>
  <!-- Header -->
  <div
    class="flex flex-col gap-3 px-3 py-3 border-b shrink-0"
    style="border-color: var(--color-border);"
  >
    <button type="button" class="new-note-action" onclick={onCreateNote} aria-label="New note">
      <Plus size={15} />New note
    </button>
    <div class="flex flex-wrap items-center gap-1">
      <button
        type="button"
        class="flex flex-1 items-center justify-center p-1.5 h-7 rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-text-muted);"
        onclick={onOpenTrash}
        title="Recover notes from Trash"
        aria-label="Open Notes Trash"
      >
        <Trash2 size={13} />
      </button>
      <button
        type="button"
        class="flex flex-1 items-center justify-center p-1.5 h-7 rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-text-muted);"
        onclick={() => void notesStore.exportVault()}
        title="Export lossless project vault"
        aria-label="Export lossless project vault"
      >
        <Download size={13} />
      </button>
      <button
        type="button"
        class="flex flex-1 items-center justify-center p-1.5 h-7 rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-text-muted);"
        disabled={vaultRestoreComponentLoading}
        onclick={onOpenVaultRestore}
        title="Preview and restore a vault archive"
        aria-label="Restore Notes vault"
      >
        {#if vaultRestoreComponentLoading}<LoaderCircle
            class="animate-spin"
            size={13}
          />{:else}<ArchiveRestore size={13} />{/if}
      </button>
      <button
        type="button"
        class="flex flex-1 items-center justify-center p-1.5 h-7 rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-text-muted);"
        onclick={onOpenQuickSwitcher}
        title="Quick switcher ({formatShortcut('Mod+O')})"
        aria-label="Open note quick switcher"
      >
        <Search size={13} />
      </button>
      <input
        bind:this={importInputEl}
        type="file"
        class="hidden"
        accept=".md,.markdown,.html,.htm,text/markdown,text/html"
        onchange={onImportFile}
      />
      <button
        type="button"
        class="flex flex-1 items-center justify-center p-1.5 h-7 rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-text-muted);"
        onclick={() => importInputEl?.click()}
        title="Import Markdown or HTML"
        aria-label="Import note"
      >
        <Upload size={13} />
      </button>
      <button
        type="button"
        class="flex flex-1 items-center justify-center p-1.5 h-7 rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-text-muted);"
        onclick={() => void notesStore.syncProjectDocuments()}
        title="Re-index project Markdown and HTML"
        aria-label="Re-index project documents"
      >
        <RefreshCw size={13} />
      </button>
      <button
        bind:this={settingsTriggerEl}
        type="button"
        class="flex flex-1 items-center justify-center p-1.5 h-7 rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
        style="color: {showEditorSettings ? 'var(--color-accent)' : 'var(--color-text-muted)'};"
        onclick={onToggleSettings}
        title="Notes editor settings"
        aria-label="Notes editor settings"
        aria-expanded={showEditorSettings}
      >
        <Settings size={13} />
      </button>
      <button
        type="button"
        class="flex flex-1 items-center justify-center p-1.5 h-7 rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-text-muted);"
        onclick={onOpenGraph}
        title="Graph view"
        aria-label="Graph view"
      >
        <Share2 size={13} />
      </button>
    </div>
  </div>

  <!-- Search -->
  <div class="px-3 py-2 shrink-0">
    <div class="relative flex items-center">
      <Search
        size={12}
        class="absolute left-2.5 pointer-events-none"
        style="color: var(--color-text-muted);"
      />
      <input
        type="text"
        placeholder="Search notes..."
        class="w-full h-7 rounded-lg border pl-7 pr-3 text-xs"
        style="
          background: var(--color-surface-2);
          border-color: var(--color-border);
          color: var(--color-text-primary);
        "
        bind:value={searchInput}
        oninput={() => {
          if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
          searchDebounceTimer = setTimeout(() => {
            searchQuery = searchInput;
            void notesStore.setSearchQuery(searchInput);
          }, 300);
        }}
      />
    </div>
    {#if searchQuery && notesStore.searchResultsTruncated}
      <p class="mt-1.5 px-1 text-[11px]" style="color: var(--color-warning);" role="status">
        Showing the top {notesStore.searchResultLimit} full-text matches. Refine the query to narrow
        the vault.
      </p>
    {/if}
  </div>

  <!-- Folder tree -->
  {#if notesStore.folderTree.length > 0}
    <div class="shrink-0 px-2 pb-1">
      <div
        class="text-[11px] font-medium px-2 mb-1"
        style="color: var(--color-text-muted);"
      >
        {projectStore.scope === 'all' ? 'Folders in all projects' : 'Folders in this project'}
      </div>
      {#snippet folderGlyph(path: string, open: boolean)}
        {#if notesStore.folderAppearance(path)?.emoji}
          <span class="w-[11px] text-center text-[11px] leading-none" aria-hidden="true"
            >{notesStore.folderAppearance(path)?.emoji}</span
          >
        {:else if open}
          <FolderOpen size={11} style={folderTint(path) ? `color: ${folderTint(path)};` : undefined} />
        {:else}
          <Folder size={11} style={folderTint(path) ? `color: ${folderTint(path)};` : undefined} />
        {/if}
      {/snippet}
      {#snippet folderNode(node: (typeof notesStore.folderTree)[0], depth: number)}
        <div style="padding-left: {depth * 12}px;">
          <button
            type="button"
            class="notes-folder-row flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-xs transition-colors"
            class:is-selected={notesStore.selectedFolder === node.path}
            aria-current={notesStore.selectedFolder === node.path ? 'true' : undefined}
            onclick={() => {
              void notesStore.selectFolder(node.path);
              if (node.children.length > 0) toggleFolder(node.path);
            }}
            oncontextmenu={(event) =>
              onAppearanceEdit(event, { kind: 'folder', path: node.path })}
            title="Right-click to change folder icon and color"
          >
            {#if node.children.length > 0}
              {#if expandedFolders.has(node.path)}
                <ChevronDown size={10} />
                {@render folderGlyph(node.path, true)}
              {:else}
                <ChevronRight size={10} />
                {@render folderGlyph(node.path, false)}
              {/if}
            {:else}
              <span class="w-[10px]"></span>
              {@render folderGlyph(node.path, false)}
            {/if}
            <span
              class="truncate"
              style={folderTint(node.path)
                ? `color: color-mix(in srgb, ${folderTint(node.path)} 62%, var(--color-text-primary));`
                : undefined}
              >{node.name}</span
            >
            {#if node.noteCount > 0}
              <span class="ml-auto text-[11px] opacity-50">{node.noteCount}</span>
            {/if}
          </button>
          {#if expandedFolders.has(node.path) && node.children.length > 0}
            {#each node.children as child (child.path)}
              {@render folderNode(child, depth + 1)}
            {/each}
          {/if}
        </div>
      {/snippet}

      <!-- Root folder -->
      <button
        type="button"
        class="notes-folder-row flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-xs transition-colors"
        class:is-selected={notesStore.selectedFolder === '/'}
        aria-current={notesStore.selectedFolder === '/' ? 'true' : undefined}
        onclick={() => void notesStore.selectFolder('/')}
      >
        <Folder size={11} />
        <span>All Notes</span>
        <span class="ml-auto text-[11px] opacity-50">{notesStore.notes.length}</span>
      </button>
      {#each notesStore.folderTree as node (node.path)}
        {@render folderNode(node, 1)}
      {/each}
    </div>
  {/if}

  <!-- Tag filters -->
  {#if notesStore.allTags.length > 0}
    {@const allTags = notesStore.allTags.slice(0, 15)}
    <div class="shrink-0 px-3 pb-2">
      <div class="notes-section-label mb-1.5">Tags</div>
      <div class="flex flex-wrap gap-1">
        {#each allTags as tag (tag)}
          <button
            type="button"
            class="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] transition-colors hover:bg-[var(--color-surface-4)]"
            style={searchQuery === tag
              ? 'background: var(--color-accent); color: var(--color-on-accent);'
              : tagChipStyle(tag)}
            aria-pressed={searchQuery === tag}
            oncontextmenu={(event) => onAppearanceEdit(event, { kind: 'tag', tag })}
            onclick={() => {
              if (searchQuery === tag) {
                searchInput = '';
                searchQuery = '';
                void notesStore.setSearchQuery('');
              } else {
                searchInput = tag;
                searchQuery = tag;
                void notesStore.setSearchQuery(tag);
              }
            }}
          >
            {#if notesStore.tagAppearance(tag)?.emoji}
              <span aria-hidden="true">{notesStore.tagAppearance(tag)?.emoji}</span>
            {:else}
              <Tag size={8} />
            {/if}
            {tag}
          </button>
        {/each}
      </div>
    </div>
  {/if}

  <!-- Note list (virtualized — stays smooth at thousands of notes) -->
  <div class="flex-1 min-h-0 overflow-hidden">
    {#if notesStore.isLoading}
      <div class="flex items-center justify-center py-8">
        <div class="text-xs" style="color: var(--color-text-muted);">Loading...</div>
      </div>
    {:else if filteredNotes.length === 0}
      <div class="flex flex-col items-center justify-center py-10 text-center px-4">
        <StickyNote size={24} class="opacity-20 mb-2" style="color: var(--color-text-muted);" />
        <div class="text-xs" style="color: var(--color-text-muted);">
          {searchInput
            ? 'No matching notes'
            : notesStore.isIndexing
              ? 'Indexing project notes…'
              : 'No notes yet'}
        </div>
        {#if !notesStore.isIndexing}
          <button
            type="button"
            class="mt-3 text-xs px-3 py-1.5 rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: var(--color-accent);"
            onclick={onCreateNote}
          >
            + New note
          </button>
        {/if}
      </div>
    {:else}
      <VirtualList
        items={filteredNotes}
        estimateHeight={estimateNoteHeight}
        class="h-full px-2 pb-3"
      >
        {#snippet row(note)}
          <button
            type="button"
            class="w-full text-left rounded-xl px-3 py-2.5 mb-1 transition-colors border border-transparent"
            style="
              background: {notesStore.currentNote?.id === note.id
              ? 'var(--color-surface-3)'
              : 'transparent'};
              border-color: {notesStore.currentNote?.id === note.id
              ? 'var(--color-border)'
              : 'transparent'};
            "
            onclick={() => onOpenNote(note.id)}
          >
            <div class="flex items-start gap-2 min-w-0">
              <!-- One fixed icon slot so emoji, image and default icons align
                   and titles start on the same column. -->
              <span class="note-row-icon" class:is-pinned={note.pinned && !note.icon}>
                {#if note.icon}
                  <NoteIcon icon={note.icon} size={15} />
                {:else if note.pinned}
                  <Pin size={12} />
                {:else}
                  <FileText size={13} />
                {/if}
              </span>
              <div class="min-w-0 flex-1">
                <div
                  class="truncate text-xs font-medium"
                  style="color: var(--color-text-primary);"
                >
                  {note.title}
                </div>
                {#if note.content && notePreviewText(note.content, note.format, note.title)}
                  <div
                    class="truncate text-[11px] mt-0.5"
                    style="color: var(--color-text-muted);"
                  >
                    {notePreviewText(note.content, note.format, note.title)}
                  </div>
                {/if}
                {#if note.tags.length > 0}
                  <div class="flex flex-wrap gap-0.5 mt-1">
                    {#each note.tags.slice(0, 3) as tag (tag)}
                      <span
                        class="rounded px-1 py-0 text-[11px]"
                        style={tagChipStyle(tag)}
                        >{tag}</span
                      >
                    {/each}
                  </div>
                {/if}
              </div>
            </div>
          </button>
        {/snippet}
      </VirtualList>
    {/if}
  </div>
</aside>

<style>
  .new-note-action { display: flex; align-items: center; justify-content: center; gap: 7px; min-height: 36px; border-radius: 7px; background: var(--color-surface-3); color: var(--color-text-primary); font-size: 12px; font-weight: 600; }
  .new-note-action:hover { background: var(--color-surface-4); }
  .new-note-action:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
  .notes-folder-row { color: var(--color-text-secondary); }
  .notes-folder-row:hover { background: var(--color-surface-3); }
  /* Selected folder: a filled row with an accent edge, so a tinted folder name
     never has to carry the selection on its own. */
  .notes-folder-row.is-selected { background: var(--color-surface-3); color: var(--color-text-primary); box-shadow: inset 2px 0 0 var(--color-accent); }
  .notes-folder-row:focus-visible { outline: 2px solid var(--color-accent); outline-offset: -2px; }
  .notes-section-label { font-size: 12px; font-weight: 500; color: var(--color-text-muted); }
  .note-row-icon { display: inline-flex; width: 16px; height: 18px; flex-shrink: 0; align-items: center; justify-content: center; color: var(--color-text-muted); opacity: 0.7; }
  .note-row-icon:has(:global(.note-icon)) { opacity: 1; }
  .note-row-icon.is-pinned { color: var(--color-accent); opacity: 1; }
</style>
