<script lang="ts">
  import { tick } from 'svelte';
  import StickyNote from 'lucide-svelte/icons/sticky-note';
  import Plus from 'lucide-svelte/icons/plus';
  import Search from 'lucide-svelte/icons/search';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import Folder from 'lucide-svelte/icons/folder';
  import Tag from 'lucide-svelte/icons/tag';
  import X from 'lucide-svelte/icons/x';
  import FileText from 'lucide-svelte/icons/file-text';
  import Paperclip from 'lucide-svelte/icons/paperclip';
  import Download from 'lucide-svelte/icons/download';
  import Bold from 'lucide-svelte/icons/bold';
  import Italic from 'lucide-svelte/icons/italic';
  import Heading2 from 'lucide-svelte/icons/heading-2';
  import List from 'lucide-svelte/icons/list';
  import Code2 from 'lucide-svelte/icons/code-2';
  import Share2 from 'lucide-svelte/icons/share-2';
  import type { NoteAttachment, NoteWithLinks } from '@koryphaios/shared';
  import { notesStore } from '$lib/stores/notes.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { projectDisplayName, projectStore } from '$lib/stores/project.svelte';
  import { formatShortcut } from '$lib/utils/platform';
  import type { DraftBackupState } from '$lib/utils/durable-note-draft';
  import type { NoteAppearanceTarget } from '../NoteAppearanceEditor.svelte';
  import NotePropertiesPanel from '../NotePropertiesPanel.svelte';
  import NoteAppearances from '../NoteAppearances.svelte';
  import NoteIcon from '../NoteIcon.svelte';
  import {
    collectAllFolderPaths,
    folderTint,
    formatBytes,
    tagChipStyle,
  } from './panel-utils';

  interface Props {
    currentNote: NoteWithLinks | null;
    titleInput: string;
    folderInput: string;
    contentInput: string;
    tags: string[];
    /** Shown in the status line; writes happen through onEdit (scheduleAutosave). */
    isDirty: boolean;
    draftBackupState: DraftBackupState;
    draftBackupError: string | null;
    contentBytes: number;
    noteByteLimit: number;
    attachmentUrls: Record<string, string>;
    attachmentLoadErrors: Set<string>;
    /** Exposed so the panel can focus/select after creating a note. */
    titleInputEl?: HTMLInputElement;
    contentAreaEl?: HTMLTextAreaElement;
    /** The panel's scheduleAutosave: marks dirty, bumps version, arms the timer. */
    onEdit: () => void;
    onIconMenuAt: (x: number, y: number) => void;
    onIconContextMenu: (event: MouseEvent) => void;
    onAppearanceEdit: (event: MouseEvent, target: NoteAppearanceTarget) => void;
    onDeleteAttachment: (attachment: NoteAttachment) => void;
    onRetryAttachmentLoad: () => void;
    onOpenNote: (noteId: string) => void;
    onOpenCanvas: (noteId: string) => void;
    onShowBases: () => void;
    onCreateNote: () => void;
    onOpenQuickSwitcher: () => void;
  }

  let {
    currentNote,
    titleInput = $bindable(''),
    folderInput = $bindable(''),
    contentInput = $bindable(''),
    tags = $bindable<string[]>([]),
    isDirty,
    draftBackupState,
    draftBackupError,
    contentBytes,
    noteByteLimit,
    attachmentUrls,
    attachmentLoadErrors,
    titleInputEl = $bindable(undefined),
    contentAreaEl = $bindable(undefined),
    onEdit,
    onIconMenuAt,
    onIconContextMenu,
    onAppearanceEdit,
    onDeleteAttachment,
    onRetryAttachmentLoad,
    onOpenNote,
    onOpenCanvas,
    onShowBases,
    onCreateNote,
    onOpenQuickSwitcher,
  }: Props = $props();

  let dragOver = $state(false);
  let editorAreaEl = $state<HTMLDivElement | undefined>(undefined);
  let tagsInput = $state('');
  let folderSuggestions = $state<string[]>([]);
  let showFolderSuggestions = $state(false);
  let folderActiveIndex = $state(0);

  /** Folder segments of the open note, for the breadcrumb. */
  let crumbFolders = $derived(
    (currentNote?.folderPath || '/').split('/').filter(Boolean),
  );
  let attachments = $derived(currentNote?.attachments ?? []);

  // [[ wikilink autocomplete for the content textarea.
  let showWikilinkMenu = $state(false);
  let wikilinkQuery = $state('');
  let wikilinkStart = $state(-1);
  let wikilinkActiveIndex = $state(0);
  let wikilinkSuggestions = $derived.by(() => {
    if (!showWikilinkMenu) return [] as { id: string; title: string }[];
    const q = wikilinkQuery.toLowerCase();
    return notesStore.notes
      .filter((n) => n.id !== currentNote?.id && (!q || n.title.toLowerCase().includes(q)))
      .slice(0, 8)
      .map((n) => ({ id: n.id, title: n.title }));
  });

  function onContentInput() {
    onEdit();
    const el = contentAreaEl;
    if (!el) return;
    const upto = contentInput.slice(0, el.selectionStart);
    const open = upto.lastIndexOf('[[');
    if (open >= 0 && !upto.slice(open).includes(']]') && !upto.slice(open).includes('\n')) {
      wikilinkStart = open;
      wikilinkQuery = upto.slice(open + 2);
      showWikilinkMenu = true;
      wikilinkActiveIndex = 0;
    } else {
      showWikilinkMenu = false;
    }
  }

  function updatePropertiesContent(nextContent: string): void {
    if (nextContent === contentInput) return;
    contentInput = nextContent;
    onEdit();
  }

  async function insertMarkdown(prefix: string, suffix = '', placeholder = 'text') {
    const editor = contentAreaEl;
    if (!editor) return;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const selected = contentInput.slice(start, end) || placeholder;
    const replacement = prefix + selected + suffix;
    editor.focus();
    let inserted = false;
    try { inserted = document.execCommand('insertText', false, replacement); } catch { /* Webview fallback. */ }
    contentInput = inserted ? editor.value : contentInput.slice(0, start) + replacement + contentInput.slice(end);
    await tick();
    editor.setSelectionRange(start + prefix.length, start + prefix.length + selected.length);
    onContentInput();
  }

  function handleContentKeydown(event: KeyboardEvent) {
    if (!showWikilinkMenu || wikilinkSuggestions.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      wikilinkActiveIndex = (wikilinkActiveIndex + 1) % wikilinkSuggestions.length;
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      wikilinkActiveIndex =
        (wikilinkActiveIndex - 1 + wikilinkSuggestions.length) % wikilinkSuggestions.length;
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const suggestion = wikilinkSuggestions[wikilinkActiveIndex];
      if (suggestion) insertWikilink(suggestion.title);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      showWikilinkMenu = false;
    }
  }

  function insertWikilink(title: string) {
    const el = contentAreaEl;
    if (!el || wikilinkStart < 0) return;
    const before = contentInput.slice(0, wikilinkStart);
    const after = contentInput.slice(el.selectionStart);
    contentInput = `${before}[[${title}]]${after}`;
    showWikilinkMenu = false;
    onEdit();
    void tick().then(() => {
      const pos = (before + `[[${title}]]`).length;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  }

  // ── Tags ──────────────────────────────────────────────────────────────────
  function handleTagsKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addTag(tagsInput.replace(/,$/, '').trim());
    } else if (e.key === 'Backspace' && !tagsInput && tags.length > 0) {
      tags = tags.slice(0, -1);
      onEdit();
    }
  }

  function addTag(t: string) {
    const clean = t.trim().toLowerCase().replace(/\s+/g, '-');
    if (clean && !tags.includes(clean)) {
      tags = [...tags, clean];
      onEdit();
    }
    tagsInput = '';
  }

  function removeTag(t: string) {
    tags = tags.filter((x) => x !== t);
    onEdit();
  }

  // ── Folder autocomplete ───────────────────────────────────────────────────
  function handleFolderInput() {
    onEdit();
    const q = folderInput.toLowerCase();
    const allPaths = collectAllFolderPaths(notesStore.folderTree);
    folderSuggestions = q
      ? allPaths.filter((p) => p.toLowerCase().includes(q) && p !== folderInput)
      : [];
    showFolderSuggestions = folderSuggestions.length > 0;
    folderActiveIndex = 0;
  }

  function chooseFolder(path: string): void {
    folderInput = path;
    showFolderSuggestions = false;
    onEdit();
  }

  function handleFolderKeydown(event: KeyboardEvent): void {
    if (!showFolderSuggestions || folderSuggestions.length === 0) return;
    const visible = folderSuggestions.slice(0, 6);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      folderActiveIndex = (folderActiveIndex + 1) % visible.length;
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      folderActiveIndex = (folderActiveIndex - 1 + visible.length) % visible.length;
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const suggestion = visible[folderActiveIndex];
      if (suggestion) chooseFolder(suggestion);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      showFolderSuggestions = false;
    }
  }

  // ── File attachment drag-drop ─────────────────────────────────────────────
  function handleDragOver(e: DragEvent) {
    e.preventDefault();
    dragOver = true;
  }

  function handleDragLeave() {
    dragOver = false;
  }

  async function handleDrop(e: DragEvent) {
    e.preventDefault();
    dragOver = false;
    const note = notesStore.currentNote;
    if (!note) {
      toastStore.error('Open a note first to attach files');
      return;
    }
    const files = Array.from(e.dataTransfer?.files ?? []);
    for (const file of files) {
      const attachment = await notesStore.uploadAttachment(note.id, file);
      if (attachment) {
        // Insert embed at cursor in textarea
        const embedText = attachment.mimeType.startsWith('image/')
          ? `![[${attachment.filename}]]`
          : `[[${attachment.filename}]]`;
        insertAtCursor(contentAreaEl, embedText);
        onEdit();
      }
    }
  }

  function insertAtCursor(el: HTMLTextAreaElement | undefined, text: string) {
    if (!el) return;
    const start = el.selectionStart ?? contentInput.length;
    const end = el.selectionEnd ?? contentInput.length;
    contentInput = contentInput.slice(0, start) + text + contentInput.slice(end);
    tick().then(() => {
      el.selectionStart = el.selectionEnd = start + text.length;
    });
  }

  // ── Attachment helpers ─────────────────────────────────────────────────────
  function attachmentSrc(a: NoteAttachment): string {
    return attachmentUrls[a.id] ?? '';
  }

  async function handleFileInputChange(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const note = notesStore.currentNote;
    if (!note || !input.files?.length) return;
    for (const file of Array.from(input.files)) {
      const attachment = await notesStore.uploadAttachment(note.id, file);
      if (attachment) {
        const embedText = attachment.mimeType.startsWith('image/')
          ? `![[${attachment.filename}]]`
          : `[[${attachment.filename}]]`;
        insertAtCursor(contentAreaEl, embedText);
        onEdit();
      }
    }
    input.value = '';
  }
</script>

{#if currentNote}
  <!-- Editor view -->
    <div
      bind:this={editorAreaEl}
      class="h-full overflow-y-auto flex flex-col"
      style="background: var(--color-surface-0);"
      ondragover={handleDragOver}
      ondragleave={handleDragLeave}
      ondrop={handleDrop}
      role="region"
      aria-label="Note editor"
    >
      {#if dragOver}
        <div
          class="absolute inset-0 z-10 flex items-center justify-center rounded-lg border-2 border-dashed pointer-events-none"
          style="border-color: var(--color-accent); background: rgba(var(--color-accent-rgb), 0.08);"
        >
          <div class="text-sm font-medium" style="color: var(--color-accent);">
            Drop files to attach
          </div>
        </div>
      {/if}

      <div class="note-document-page flex flex-col gap-4">
        <!-- Breadcrumb: project › folders. Folder crumbs filter the list. -->
        <nav class="note-breadcrumb" aria-label="Note location">
          <button
            type="button"
            class="note-crumb"
            title="Show all notes"
            onclick={() => void notesStore.selectFolder('/')}
          >{projectDisplayName(projectStore.currentPath) || 'Notes'}</button>
          {#each crumbFolders as segment, index (index)}
            {@const crumbPath = `/${crumbFolders.slice(0, index + 1).join('/')}`}
            <ChevronRight size={12} class="note-crumb-sep" aria-hidden="true" />
            <button
              type="button"
              class="note-crumb"
              title={`Show notes in ${crumbPath}`}
              onclick={() => void notesStore.selectFolder(crumbPath)}
            >{segment}</button>
          {/each}
          <ChevronRight size={12} class="note-crumb-sep" aria-hidden="true" />
          <span class="note-crumb-current" aria-current="page">{titleInput.trim() || 'Untitled'}</span>
        </nav>
        <!-- Title -->
        <div class="flex items-center gap-3">
          <button type="button" class="shrink-0 rounded-lg p-1 hover:bg-[var(--color-surface-2)]"
            aria-label="Customize note icon" title="Customize note icon"
            oncontextmenu={onIconContextMenu}
            onclick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              onIconMenuAt(rect.left, rect.bottom + 6);
            }}><NoteIcon icon={currentNote.icon} size={30} /></button>
        <input
          bind:this={titleInputEl}
          type="text"
          placeholder="Note title..."
          class="note-title-input w-full bg-transparent border-none outline-none"
          style="color: var(--color-text-primary);"
          bind:value={titleInput}
          disabled={Boolean(currentNote.sourcePath) && !currentNote.vaultFile}
          oninput={onEdit}
          oncontextmenu={onIconContextMenu}
        />
        </div>

        {#if currentNote.sourcePath}
          <div
            class="flex items-center gap-2 rounded-xl border px-3 py-2 text-xs"
            style="border-color: var(--color-border); background: var(--color-surface-2); color: var(--color-text-secondary);"
          >
            <FileText size={12} style="color: var(--color-accent);" />
            <span class="font-mono truncate">{currentNote.sourcePath}</span>
            <span class="ml-auto shrink-0 text-[11px]" style="color: var(--color-text-muted);"
              >{currentNote.vaultFile ? 'Vault file' : 'Live project file'}</span
            >
          </div>
        {/if}

        <!-- Metadata row -->
        <div class="flex flex-wrap items-center gap-3">
          <!-- Folder path -->
          <div class="relative flex items-center gap-1.5">
            <span
              class="inline-flex items-center"
              role="group"
              aria-label="Folder icon and color"
              oncontextmenu={(event) =>
                onAppearanceEdit(event, { kind: 'folder', path: currentNote.folderPath })}
              title="Right-click to change folder icon and color"
            >
              {#if notesStore.folderAppearance(currentNote.folderPath)?.emoji}
                <span class="text-xs leading-none" aria-hidden="true"
                  >{notesStore.folderAppearance(currentNote.folderPath)?.emoji}</span
                >
              {:else}
                <Folder
                  size={12}
                  style="color: {folderTint(currentNote.folderPath) ?? 'var(--color-text-muted)'};"
                />
              {/if}
            </span>
            <input
              type="text"
              placeholder="/"
              class="bg-transparent border-none outline-none text-xs"
              style="color: var(--color-text-secondary); width: 140px;"
              bind:value={folderInput}
              disabled={Boolean(currentNote.sourcePath) && !currentNote.vaultFile}
              oninput={handleFolderInput}
              onkeydown={handleFolderKeydown}
              role="combobox"
              aria-label="Note folder"
              aria-autocomplete="list"
              aria-expanded={showFolderSuggestions}
              aria-controls={showFolderSuggestions ? 'note-folder-suggestions' : undefined}
              aria-activedescendant={showFolderSuggestions
                ? `note-folder-option-${folderActiveIndex}`
                : undefined}
              onblur={() => {
                showFolderSuggestions = false;
              }}
            />
            {#if showFolderSuggestions}
              <div
                id="note-folder-suggestions"
                class="absolute top-full left-0 z-20 mt-1 rounded-lg border shadow-xl overflow-hidden"
                style="background: var(--color-surface-2); border-color: var(--color-border); min-width: 160px;"
                role="listbox"
                aria-label="Folder suggestions"
              >
                {#each folderSuggestions.slice(0, 6) as sug, index (sug)}
                  <button
                    id={`note-folder-option-${index}`}
                    type="button"
                    role="option"
                    tabindex="-1"
                    aria-selected={index === folderActiveIndex}
                    class="w-full text-left px-3 py-1.5 text-xs hover:bg-[var(--color-surface-3)] transition-colors"
                    style="color: var(--color-text-secondary);"
                    onmousedown={(event) => {
                      event.preventDefault();
                      chooseFolder(sug);
                    }}>{sug}</button
                  >
                {/each}
              </div>
            {/if}
          </div>

          <!-- Tags -->
          <div class="flex items-center flex-wrap gap-1">
            <Tag size={11} style="color: var(--color-text-muted);" />
            {#each tags as tag (tag)}
              <span
                class="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px]"
                style={tagChipStyle(tag)}
                role="group"
                aria-label="Tag {tag}"
                oncontextmenu={(event) => onAppearanceEdit(event, { kind: 'tag', tag })}
              >
                {#if notesStore.tagAppearance(tag)?.emoji}<span aria-hidden="true"
                    >{notesStore.tagAppearance(tag)?.emoji}</span
                  >{/if}
                {tag}
                <button
                  type="button"
                  onclick={() => removeTag(tag)}
                  class="ml-0.5 hover:text-[var(--color-error)]"
                  aria-label="Remove tag"
                >
                  <X size={8} />
                </button>
              </span>
            {/each}
            <input
              type="text"
              placeholder="Add tag…"
              class="bg-transparent border-none outline-none text-xs"
              style="color: var(--color-text-muted); width: 80px;"
              bind:value={tagsInput}
              onkeydown={handleTagsKeydown}
              onblur={() => {
                if (tagsInput.trim()) addTag(tagsInput);
              }}
            />
          </div>
        </div>

        <NotePropertiesPanel
          content={contentInput}
          format={currentNote.format ?? 'markdown'}
          onchange={updatePropertiesContent}
        />

        <!-- Divider -->
        <div class="border-t" style="border-color: var(--color-border);"></div>

        <!-- Source editing retains note-specific wikilink autocomplete. -->
        <div class="note-writing-surface">
          <div class="note-writing-toolbar" role="toolbar" aria-label="Note formatting">
            {#if currentNote.format !== 'html'}
              <button type="button" title="Bold" aria-label="Bold note text" onclick={() => void insertMarkdown('**', '**')}><Bold size={15} /></button>
              <button type="button" title="Italic" aria-label="Italic note text" onclick={() => void insertMarkdown('*', '*')}><Italic size={15} /></button>
              <span class="note-toolbar-divider"></span>
              <button type="button" title="Heading" aria-label="Insert note heading" onclick={() => void insertMarkdown('\n## ', '\n', 'Heading')}><Heading2 size={16} /></button>
              <button type="button" title="List" aria-label="Insert note list" onclick={() => void insertMarkdown('\n- ', '\n', 'List item')}><List size={16} /></button>
              <button type="button" title="Code" aria-label="Code in note" onclick={() => void insertMarkdown('`', '`', 'code')}><Code2 size={15} /></button>
              <button type="button" title="Link another note" aria-label="Insert note link" onclick={() => void insertMarkdown('[[', ']]', '')}><Share2 size={15} /></button>
            {/if}
            <span class="ml-auto text-[11px] text-[var(--color-text-muted)]">{currentNote.format === 'html' ? 'HTML source' : 'Markdown · [[note links]]'}</span>
          </div>
          <div class="relative">
          <textarea
            bind:this={contentAreaEl}
            class="note-source-input w-full min-h-[400px] bg-transparent border-none outline-none resize-none"
            style="color: var(--color-text-primary);"
            placeholder="Capture your findings, ideas, or research…"
            aria-label="Note content"
            bind:value={contentInput}
            oninput={onContentInput}
            onkeydown={handleContentKeydown}
            onblur={() => {
              setTimeout(() => (showWikilinkMenu = false), 150);
            }}
            aria-describedby="note-editor-status"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={showWikilinkMenu && wikilinkSuggestions.length > 0}
            aria-controls={showWikilinkMenu && wikilinkSuggestions.length > 0
              ? 'note-wikilink-suggestions'
              : undefined}
            aria-activedescendant={showWikilinkMenu && wikilinkSuggestions.length > 0
              ? `note-wikilink-option-${wikilinkSuggestions[wikilinkActiveIndex]?.id}`
              : undefined}
          ></textarea>
          {#if showWikilinkMenu && wikilinkSuggestions.length > 0}
            <div
              id="note-wikilink-suggestions"
              class="absolute z-30 mt-1 rounded-lg border shadow-xl overflow-hidden"
              style="background: var(--color-surface-2); border-color: var(--color-border); min-width: 200px; max-width: 320px;"
              role="listbox"
              aria-label="Note link suggestions"
            >
              <div class="notes-section-label px-3 pb-1 pt-1.5">Link a note</div>
              {#each wikilinkSuggestions as sug, index (sug.id)}
                <button
                  id={`note-wikilink-option-${sug.id}`}
                  type="button"
                  role="option"
                  tabindex="-1"
                  aria-selected={index === wikilinkActiveIndex}
                  class="w-full text-left px-3 py-1.5 text-xs hover:bg-[var(--color-surface-3)] transition-colors truncate"
                  style="color: var(--color-text-secondary);"
                  onmousedown={(e) => {
                    e.preventDefault();
                    insertWikilink(sug.title);
                  }}>{sug.title}</button
                >
              {/each}
            </div>
          {/if}
          </div>
        </div>

        <div
          id="note-editor-status"
          class="flex items-center justify-between text-[11px]"
          style="color: var(--color-text-muted);"
        >
          <span class="flex flex-wrap items-center gap-x-1">
            <span
              >{notesStore.settings.autosaveEnabled
                ? `Autosave after ${(notesStore.settings.autosaveDelayMs / 1000).toFixed(1)}s`
                : `Autosave off · only ${formatShortcut('Mod+S')} or Save writes to disk`}</span
            >
            {#if isDirty}
              <span aria-hidden="true">·</span>
              <span
                title={draftBackupError ?? 'The editor is backed up separately from note saves'}
                style="color: {draftBackupState === 'error' || draftBackupState === 'conflict'
                  ? 'var(--color-error)'
                  : draftBackupState === 'backed-up'
                    ? 'var(--color-success)'
                    : 'var(--color-text-muted)'};"
              >
                {draftBackupState === 'backing-up'
                  ? 'Backing up…'
                  : draftBackupState === 'backed-up'
                    ? 'Backed up'
                    : draftBackupState === 'conflict'
                      ? 'Backup conflict'
                      : draftBackupState === 'error'
                        ? 'Backup failed'
                        : 'Backup queued'}
              </span>
            {/if}
          </span>
          <span
            >{contentInput.split(/\s+/).filter(Boolean).length.toLocaleString()} words · {formatBytes(
              contentBytes,
            )}{#if notesStore.settings.noteSizeLimitEnabled}
              / {formatBytes(noteByteLimit)}{/if}</span
          >
        </div>

        <!-- Attachments -->
        <div class="border-t pt-4" style="border-color: var(--color-border);">
          <div class="flex items-center justify-between mb-3">
            <div class="notes-section-label flex items-center gap-1.5">
              <Paperclip size={12} />
              Attachments
            </div>
            <label
              class="flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] cursor-pointer transition-colors hover:bg-[var(--color-surface-3)]"
              style="color: var(--color-text-muted);"
              title="Upload file"
            >
              <Plus size={10} />
              Add
              <input
                type="file"
                class="hidden"
                multiple
                accept=".png,.jpg,.jpeg,.gif,.webp,.pdf,.txt,.log,.md,.markdown,.json,.zip,image/png,image/jpeg,image/gif,image/webp,application/pdf,text/plain,text/markdown,application/json,application/zip"
                onchange={handleFileInputChange}
              />
            </label>
          </div>

          {#if attachments.length === 0}
            <div
              class="border-2 border-dashed rounded-xl flex flex-col items-center justify-center py-6 text-xs"
              style="border-color: var(--color-border); color: var(--color-text-muted);"
            >
              <Paperclip size={18} class="opacity-30 mb-1" />
              Drag & drop files here
            </div>
          {:else}
            <div class="grid grid-cols-3 gap-2">
              {#each attachments as att (att.id)}
                <div
                  class="group relative rounded-lg border overflow-hidden"
                  style="border-color: var(--color-border); background: var(--color-surface-2);"
                >
                  {#if att.mimeType.startsWith('image/') && attachmentSrc(att)}
                    <img
                      src={attachmentSrc(att)}
                      alt={att.filename}
                      class="w-full h-20 object-cover"
                    />
                  {:else}
                    <div class="flex flex-col items-center justify-center py-4">
                      <FileText size={20} style="color: var(--color-text-muted);" />
                      {#if attachmentLoadErrors.has(att.id)}
                        <button
                          type="button"
                          class="mt-2 rounded-md px-2 py-1 text-[11px] font-medium"
                          style="background: var(--color-error-bg); color: var(--color-error);"
                          onclick={onRetryAttachmentLoad}
                          aria-label={`Retry loading ${att.filename}`}>Retry load</button
                        >
                      {/if}
                    </div>
                  {/if}
                  <div class="p-1.5">
                    <div
                      class="text-[11px] truncate"
                      style="color: var(--color-text-secondary);"
                    >
                      {att.filename}
                    </div>
                  </div>
                  <!-- Actions overlay -->
                  <div
                    class="absolute top-1 right-1 flex gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
                  >
                    {#if attachmentSrc(att)}
                      <a
                        href={attachmentSrc(att)}
                        download={att.filename}
                        class="rounded border p-1 transition-colors hover:bg-[var(--color-surface-3)]"
                        style="background: var(--color-surface-1); border-color: var(--color-border); color: var(--color-text-primary);"
                        title="Download"
                        aria-label="Download {att.filename}"
                      >
                        <Download size={10} />
                      </a>
                    {/if}
                    <button
                      type="button"
                      class="rounded border p-1 transition-colors hover:bg-[var(--color-error)]"
                      style="background: var(--color-surface-1); border-color: var(--color-border); color: var(--color-text-primary);"
                      onclick={() => onDeleteAttachment(att)}
                      title="Delete"
                      aria-label="Delete {att.filename}"
                    >
                      <X size={10} />
                    </button>
                  </div>
                </div>
              {/each}
            </div>
          {/if}
        </div>

        <!-- Where this note appears: backlinks, relationships, canvases, Bases -->
        {#if currentNote}
          <NoteAppearances
            noteId={currentNote.id}
            onOpenNote={(id) => onOpenNote(id)}
            onOpenCanvas={onOpenCanvas}
            onShowBases={onShowBases}
          />
        {/if}

        <!-- Outlinks -->
        {#if currentNote && currentNote.outlinks && currentNote.outlinks.length > 0}
          <div class="border-t pt-4 pb-8" style="border-color: var(--color-border);">
            <div
              class="text-xs font-medium mb-2"
              style="color: var(--color-text-muted);"
            >
              Outlinks ({currentNote.outlinks.length})
            </div>
            <div class="space-y-1">
              {#each currentNote.outlinks as outlinkId (outlinkId)}
                {@const outNote = notesStore.notes.find((n) => n.id === outlinkId)}
                {#if outNote}
                  <button
                    type="button"
                    class="flex items-center gap-2 w-full text-left px-3 py-1.5 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
                    style="color: var(--color-text-secondary);"
                    onclick={() => onOpenNote(outlinkId)}
                  >
                    <FileText size={11} style="color: var(--color-text-muted);" />
                    {outNote.title}
                  </button>
                {/if}
              {/each}
            </div>
          </div>
        {/if}
      </div>
    </div>
{:else}
  <!-- Empty state: no note selected. Offers the next action and the
         keyboard routes, nothing more. -->
    <div
      class="flex-1 flex flex-col items-center justify-center h-full px-6"
      style="background: var(--color-surface-1);"
    >
      <div class="notes-empty">
        <StickyNote size={28} class="notes-empty-icon" aria-hidden="true" />
        <h3>Pick a note or start a new one</h3>
        <p>Choose a note from the list, or jump to any note by name.</p>
        <div class="notes-empty-actions">
          <button type="button" class="notes-empty-primary" onclick={onCreateNote}>
            <Plus size={14} /> New note
          </button>
          <button type="button" class="notes-empty-secondary" onclick={onOpenQuickSwitcher}>
            <Search size={13} /> Open note…
            <kbd>{formatShortcut('Mod+O')}</kbd>
          </button>
        </div>
      </div>
    </div>
  {/if}

<style>
  /* Reading measure: ~72 characters of body text. The editor page and the
     rendered preview share it so switching views never reflows the column. */
  .note-document-page { width: calc(100% - 48px); max-width: 46rem; margin: 16px auto 48px; padding: 24px 32px 32px; }
  .note-title-input { font-size: 1.75rem; font-weight: 700; line-height: 1.2; letter-spacing: -0.015em; font-family: var(--font-sans); }
  .note-title-input::placeholder { color: var(--color-text-muted); }
  .note-breadcrumb { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; min-width: 0; font-size: 12px; color: var(--color-text-muted); }
  .note-crumb { max-width: 14rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 2px 6px; border-radius: 5px; color: var(--color-text-muted); }
  .note-crumb:hover { background: var(--color-surface-2); color: var(--color-text-primary); }
  .note-crumb:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 1px; }
  .note-crumb-current { min-width: 0; max-width: 20rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 2px 6px; color: var(--color-text-secondary); }
  .note-breadcrumb :global(.note-crumb-sep) { flex-shrink: 0; opacity: 0.6; }
  .notes-section-label { font-size: 12px; font-weight: 500; color: var(--color-text-muted); }
  .notes-empty { display: flex; max-width: 22rem; flex-direction: column; align-items: center; text-align: center; }
  .notes-empty :global(.notes-empty-icon) { margin-bottom: 14px; color: var(--color-text-muted); opacity: 0.5; }
  .notes-empty h3 { font-size: 14px; font-weight: 600; color: var(--color-text-primary); }
  .notes-empty p { margin-top: 4px; font-size: 12.5px; line-height: 1.55; color: var(--color-text-muted); }
  .notes-empty-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; margin-top: 18px; }
  .notes-empty-primary, .notes-empty-secondary { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; padding: 0 12px; border-radius: 8px; font-size: 12.5px; font-weight: 500; }
  .notes-empty-primary { background: var(--color-accent); color: var(--color-on-accent); }
  .notes-empty-primary:hover { background: var(--color-accent-hover); }
  .notes-empty-secondary { border: 1px solid var(--color-border); color: var(--color-text-secondary); }
  .notes-empty-secondary:hover { background: var(--color-surface-2); color: var(--color-text-primary); }
  .notes-empty-secondary kbd { margin-left: 4px; padding: 1px 5px; border-radius: 4px; background: var(--color-surface-3); color: var(--color-text-muted); font-family: var(--font-sans); font-size: 11px; }
  .notes-empty-primary:focus-visible, .notes-empty-secondary:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
  .note-writing-surface { overflow: hidden; }
  .note-writing-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; border-bottom: 1px solid color-mix(in srgb, var(--color-text-muted) 12%, transparent); padding: 8px 4px; }
  .note-writing-toolbar button { display: inline-flex; align-items: center; justify-content: center; min-width: 32px; min-height: 32px; border-radius: 6px; color: var(--color-text-secondary); }
  .note-writing-toolbar button:hover { background: var(--color-surface-3); color: var(--color-text-primary); }
  .note-writing-toolbar button:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
  .note-toolbar-divider { width: 1px; height: 18px; margin: 0 4px; background: var(--color-border); }
  /* Markdown source in the reading face, not a code font: notes are prose
     first. Tab stops stay narrow for nested lists. */
  .note-source-input { display: block; padding: 22px 4px; font-family: var(--font-sans); font-size: 15px; line-height: 1.75; tab-size: 4; }
  .note-source-input::placeholder { color: var(--color-text-muted); }
  @container notes (max-width: 640px) {
    .note-document-page { width: calc(100% - 24px); margin: 12px auto; padding: 12px; }
    .note-source-input { padding: 16px; }
  }
</style>
