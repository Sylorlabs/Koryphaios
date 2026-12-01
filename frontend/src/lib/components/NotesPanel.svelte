<script lang="ts">
  import type { NoteLinkTarget } from '$lib/utils/kory-link-favicon';
  import { onMount, onDestroy, tick, type Component } from 'svelte';
  import StickyNote from 'lucide-svelte/icons/sticky-note';
  import Share2 from 'lucide-svelte/icons/share-2';
  import Pin from 'lucide-svelte/icons/pin';
  import PinOff from 'lucide-svelte/icons/pin-off';
  import BookOpen from 'lucide-svelte/icons/book-open';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import History from 'lucide-svelte/icons/history';
  import Save from 'lucide-svelte/icons/save';
  import FileText from 'lucide-svelte/icons/file-text';
  import Download from 'lucide-svelte/icons/download';
  import Tag from 'lucide-svelte/icons/tag';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import Eye from 'lucide-svelte/icons/eye';
  import Code2 from 'lucide-svelte/icons/code-2';
  import LayoutGrid from 'lucide-svelte/icons/layout-grid';
  import Table2 from 'lucide-svelte/icons/table-2';
  import Check from 'lucide-svelte/icons/check';
  import LoaderCircle from 'lucide-svelte/icons/loader-circle';
  import SettingsScopeBar from './settings/SettingsScopeBar.svelte';
  import '$lib/styles/document.css';
  import { notesStore } from '$lib/stores/notes.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import { apiFetch } from '$lib/api.svelte';
  import { projectDisplayName, projectStore } from '$lib/stores/project.svelte';
  import { noteBasesStore } from '$lib/stores/note-bases.svelte';
  import { NOTE_WORKSPACE_TEMPLATES } from '@koryphaios/shared';
  import { selectProjectNavigation } from '$lib/utils/project-navigation';
  import { formatShortcut } from '$lib/utils/platform';
  import ClipboardCheck from 'lucide-svelte/icons/clipboard-check';
  import NotesQuickSwitcher from './NotesQuickSwitcher.svelte';
  import NotesRecoveryDialog, { type NotesRecoveryTab } from './NotesRecoveryDialog.svelte';
  import NoteIconContextMenu from './NoteIconContextMenu.svelte';
  import NoteAppearanceEditor, { type NoteAppearanceTarget, type NoteAppearanceUpdate } from './NoteAppearanceEditor.svelte';
  import NoteIcon from './NoteIcon.svelte';
  import NotesListSidebar from './notes/NotesListSidebar.svelte';
  import NotesStatusBanners from './notes/NotesStatusBanners.svelte';
  import NotesNoteEditor from './notes/NotesNoteEditor.svelte';
  import NotesNetworkWorkspace from './NotesNetworkWorkspace.svelte';
  import NotesViewHost from './notes/NotesViewHost.svelte';
  import {
    buildHtmlNotePreview,
    createNoteMarked,
    renderNoteMarkdownPreview,
    type NoteMarkdownSources,
  } from './notes/note-markdown';
  import {
    noteDraftKey,
    type StrandedNoteDraft,
  } from './notes/panel-utils';
  import type {
    NoteWithLinks,
    NoteAttachment,
    TrashedNote,
    NoteRevision,
    NoteRevisionSummary,
    NoteDraft,
    NoteDraftSummary,
    VaultRestoreResult,
  } from '@koryphaios/shared';
  import KorySelect from './KorySelect.svelte';
  import NotesEditorSettings from './notes/NotesEditorSettings.svelte';
  import { AttachmentObjectUrlRegistry } from '$lib/utils/attachment-object-urls';
  import {
    autosaveDelayForDraft,
    createDraftRegistry,
    draftExitAction,
    isCurrentDraftVersion,
    utf8DraftBytes,
  } from '$lib/utils/draft-save';
  import {
    DurableNoteDraftBackup,
    type DraftBackupState,
    type DurableDraftSnapshot,
  } from '$lib/utils/durable-note-draft';
  import {
    discardDurableNoteDraft,
    durableNoteDraftTransport,
    getDurableNoteDraft,
    listDurableNoteDrafts,
  } from '$lib/stores/note-drafts';

  // ── State ──────────────────────────────────────────────────────────────────
  let activeView = $state<
    'editor' | 'preview' | 'bases' | 'graph' | 'network' | 'review' | 'canvas'
  >('editor');
  let reviewCount = $state(0);
  let NotesGraphComponent = $state<Component<{
    onNodeClick: (noteId: string) => void;
  }> | null>(null);
  let NotesCanvasComponent = $state<Component<{
    onOpenNote?: (noteId: string) => void;
    initialNoteId?: string | null;
  }> | null>(null);
  let NotesBasesComponent = $state<Component<{
    onOpenNote: (noteId: string) => void;
    onOpenCanvas?: (noteId: string) => void;
    onAskAgent?: (prompt: string) => void;
  }> | null>(null);
  let NotesVaultRestoreComponent = $state<Component<{
    open: boolean;
    projectPath: string | null;
    onClose: () => void;
    onRestored: (result: VaultRestoreResult) => void | Promise<void>;
  }> | null>(null);
  let selectedCanvasId = $state<string | null>(null);
  function askAgent(prompt: string) {
    window.dispatchEvent(new CustomEvent('kory-notes-ask-agent', { detail: { prompt } }));
  }
  function openCanvas(id: string) { selectedCanvasId = id; activeView = 'canvas'; }
  let graphComponentError = $state<string | null>(null);
  let canvasComponentError = $state<string | null>(null);
  let graphComponentLoading = false;
  let canvasComponentLoading = false;
  let basesComponentError = $state<string | null>(null);
  let basesComponentLoading = false;
  let vaultRestoreComponentLoading = $state(false);
  let titleInput = $state('');
  let folderInput = $state('');
  let contentInput = $state('');
  let tags = $state<string[]>([]);
  let showTagMenu = $state(false);
  let editorIconMenu = $state<{ x: number; y: number } | null>(null);
  function openEditorIconMenu(event: MouseEvent): void {
    event.preventDefault();
    editorIconMenu = { x: event.clientX, y: event.clientY };
  }
  let availableTags = $derived(
    [...new Set(notesStore.notes.flatMap((note) => note.tags ?? []))]
      .filter((tag) => !tags.includes(tag))
      .slice(0, 8),
  );
  let pinned = $state(false);
  let includeInContext = $state(false);
  let isDirty = $state(false);
  // In-app confirmation dialog state for the trash-can delete (shift-click skips it).
  let showDeleteConfirm = $state(false);
  let notePendingDelete = $state<NoteWithLinks | null>(null);
  let notePendingDeleteWarning = $state('');
  let saveState = $state<'idle' | 'dirty' | 'saving' | 'saved' | 'error' | 'conflict'>('idle');
  let baseRevision = $state<number | null>(null);
  let editVersion = 0;
  let savePromise: Promise<boolean> | null = null;
  let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  let showQuickSwitcher = $state(false);
  let recentNoteIds = $state<string[]>([]);
  let showRecoveryDialog = $state(false);
  let showVaultRestoreDialog = $state(false);
  let recoveryTab = $state<NotesRecoveryTab>('history');
  let recoveryTrash = $state<TrashedNote[]>([]);
  let recoveryRevisions = $state<NoteRevisionSummary[]>([]);
  let selectedRecoveryRevision = $state<NoteRevision | null>(null);
  let recoveryLoading = $state(false);
  let recoveryError = $state<string | null>(null);
  let recoveryGeneration = 0;

  // ── Folder and tag appearance (emoji + color) ────────────────────────────
  let appearanceEditor = $state<{ target: NoteAppearanceTarget; x: number; y: number } | null>(
    null,
  );
  function openAppearanceEditor(event: MouseEvent, target: NoteAppearanceTarget): void {
    event.preventDefault();
    event.stopPropagation();
    appearanceEditor = { target, x: event.clientX, y: event.clientY };
  }
  function storedAppearance(target: NoteAppearanceTarget): { emoji?: string; color?: string } {
    return target.kind === 'folder'
      ? (notesStore.folderAppearance(target.path) ?? {})
      : (notesStore.tagAppearance(target.tag) ?? {});
  }
  async function saveAppearanceUpdate(
    target: NoteAppearanceTarget,
    update: NoteAppearanceUpdate,
  ): Promise<void> {
    const clear = update.emoji === null && update.color === null;
    if (target.kind === 'folder') {
      if (clear) await notesStore.clearFolderAppearance(target.path);
      else await notesStore.setFolderAppearance(target.path, update);
    } else if (clear) {
      await notesStore.clearTagAppearance(target.tag);
    } else {
      await notesStore.setTagAppearance(target.tag, update);
    }
  }
  let titleInputEl = $state<HTMLInputElement | undefined>(undefined);
  let contentAreaEl = $state<HTMLTextAreaElement | undefined>(undefined);
  let lastOpenedNoteId = $state<string | null>(null);
  // Responsive: below this width the note list collapses to a toggleable overlay
  // so the editor/graph/canvas gets the full width (phone/tablet-friendly).
  let isNarrow = $state(false);
  let showSidebar = $state(true);
  let showEditorSettings = $state(false);
  let settingsTriggerEl = $state<HTMLButtonElement | undefined>(undefined);
  let settingsCloseEl = $state<HTMLButtonElement | undefined>(undefined);
  let attachmentObjectUrls = $state<Record<string, string>>({});
  let loadedProjectPath = $state<string | null | undefined>(undefined);
  const draftRegistry = createDraftRegistry<StrandedNoteDraft>('notes-editor');
  let strandedDrafts = $state<StrandedNoteDraft[]>(draftRegistry.list());
  let strandedDraft = $derived(strandedDrafts[0] ?? null);
  let durableDrafts = $state<NoteDraftSummary[]>([]);
  let durableDraftsLoading = $state(false);
  let durableDraftError = $state<string | null>(null);
  let draftBackupState = $state<DraftBackupState>('idle');
  let draftBackupError = $state<string | null>(null);
  let draftBackupEditVersion = $state(0);
  let draftBackupAcknowledgedVersion = $state(0);
  let recoveredDraftRequiresExplicitSave = $state(false);
  const durableDraftBackup = new DurableNoteDraftBackup(durableNoteDraftTransport, (status) => {
    draftBackupState = status.state;
    draftBackupError = status.error ?? null;
    draftBackupEditVersion = status.editVersion;
    draftBackupAcknowledgedVersion = status.acknowledgedEditVersion;
  });
  let attachmentLoadErrors = $state<Set<string>>(new Set());
  let attachmentLoadGeneration = 0;
  const attachmentUrlRegistry = new AttachmentObjectUrlRegistry((path) => apiFetch(apiUrl(path)));
  function updateNarrow() {
    const wasNarrow = isNarrow;
    isNarrow = typeof window !== 'undefined' && window.innerWidth < 700;
    if (!isNarrow) showSidebar = true;
    else if (!wasNarrow && notesStore.currentNote) showSidebar = false;
  }

  async function loadGraphComponent(): Promise<void> {
    if (NotesGraphComponent || graphComponentLoading) return;
    graphComponentLoading = true;
    graphComponentError = null;
    try {
      NotesGraphComponent = (await import('./NotesGraph.svelte')).default;
    } catch (error) {
      graphComponentError = error instanceof Error ? error.message : 'Graph view failed to load';
    } finally {
      graphComponentLoading = false;
    }
  }

  async function loadCanvasComponent(): Promise<void> {
    if (NotesCanvasComponent || canvasComponentLoading) return;
    canvasComponentLoading = true;
    canvasComponentError = null;
    try {
      NotesCanvasComponent = (await import('./NotesCanvas.svelte')).default;
    } catch (error) {
      canvasComponentError = error instanceof Error ? error.message : 'Canvas view failed to load';
    } finally {
      canvasComponentLoading = false;
    }
  }

  async function loadBasesComponent(): Promise<void> {
    if (NotesBasesComponent || basesComponentLoading) return;
    basesComponentLoading = true;
    basesComponentError = null;
    try {
      NotesBasesComponent = (await import('./NotesBasesWorkspace.svelte')).default;
    } catch (error) {
      basesComponentError = error instanceof Error ? error.message : 'Bases failed to load';
    } finally {
      basesComponentLoading = false;
    }
  }

  $effect(() => {
    if (activeView === 'graph') void loadGraphComponent();
    if (activeView === 'canvas') void loadCanvasComponent();
    if (activeView === 'bases') void loadBasesComponent();
  });

  // ── Derived ───────────────────────────────────────────────────────────────
  let quickSwitcherFavoriteIds = $derived.by(() => {
    const favorites = new Set(
      notesStore.catalog.filter((note) => note.pinned).map((note) => note.id),
    );
    const currentId = notesStore.currentNote?.id;
    if (currentId) {
      if (pinned) favorites.add(currentId);
      else favorites.delete(currentId);
    }
    return [...favorites];
  });

  let currentNote = $derived(notesStore.currentNote);
  let attachments = $derived(currentNote?.attachments ?? []);
  let contentBytes = $derived(utf8DraftBytes(contentInput));
  let noteByteLimit = $derived(
    notesStore.settings.noteSizeLimitEnabled ? notesStore.settings.maxNoteBytes : 5_000_000,
  );
  let overNoteBudget = $derived(contentBytes > noteByteLimit);

  async function loadAttachmentUrls() {
    const generation = ++attachmentLoadGeneration;
    const sources = attachments.map(({ id }) => ({ id }));
    const urls = await attachmentUrlRegistry.replace(sources);
    if (generation !== attachmentLoadGeneration) return;
    attachmentObjectUrls = urls;
    attachmentLoadErrors = new Set(attachmentUrlRegistry.failedIds);
  }

  $effect(() => {
    void currentNote?.id;
    void attachments;
    void loadAttachmentUrls();
  });

  // Isolated markdown renderer for the notes preview: renders [[wikilinks]] as
  // clickable spans and leaves the global `marked` config (chat) untouched.
  const noteMarkdownSources: NoteMarkdownSources = {
    attachments: () => attachments,
    attachmentUrl: (attachmentId) => attachmentObjectUrls[attachmentId],
    notes: () => notesStore.notes,
  };
  const noteMarked = createNoteMarked(noteMarkdownSources);

  function renderMarkdownPreview(): string {
    return renderNoteMarkdownPreview({
      content: contentInput,
      currentNote,
      sources: noteMarkdownSources,
      marked: noteMarked,
    });
  }

  // Parsing Markdown, running plugins, and sanitizing HTML can be expensive for
  // large notes. Keep typing responsive by coalescing rapid edits into one
  // preview render instead of rebuilding the whole document per keystroke.
  let markdownPreview = $state('');
  let previewRenderTimer: ReturnType<typeof setTimeout> | null = null;
  $effect(() => {
    void currentNote?.id;
    void currentNote?.format;
    void contentInput;
    void notesStore.notes;
    if (previewRenderTimer) clearTimeout(previewRenderTimer);
    previewRenderTimer = setTimeout(() => {
      markdownPreview = renderMarkdownPreview();
      previewRenderTimer = null;
    }, 100);
    return () => {
      if (previewRenderTimer) clearTimeout(previewRenderTimer);
    };
  });

  let htmlPreview = $derived(buildHtmlNotePreview(contentInput, currentNote?.format));

  // ── Load on mount ─────────────────────────────────────────────────────────
  onMount(() => {
    notesStore.isPanelOpen = true;
    window.addEventListener('keydown', handleGlobalKeydown);
    window.addEventListener('open-notes-graph', handleOpenGraphEvent);
    window.addEventListener('kory-notes-open-target', handleOpenNoteTarget);
    window.addEventListener('kory-notes-review-draft', handleReviewDraftEvent);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    updateNarrow();
    window.addEventListener('resize', updateNarrow);
  });

  function handleVisibilityChange() {
    if (document.visibilityState === 'hidden' && isDirty) {
      void durableDraftBackup.flush();
      if (notesStore.settings.autosaveEnabled && !recoveredDraftRequiresExplicitSave) {
        void saveCurrentNote();
      }
    }
  }

  // "Open Graph View" (Settings → Notes) must land ON the graph, not the editor.
  function handleOpenGraphEvent() {
    activeView = 'graph';
    void notesStore.fetchGraph();
  }

  /** Resolve chat links, then use the same draft protection as sidebar navigation. */
  async function handleOpenNoteTarget(event: Event): Promise<void> {
    const target = (event as CustomEvent<NoteLinkTarget>).detail;
    if (!target) return;
    const project = projectStore.currentPath;
    const id = await notesStore.resolveNoteTarget(target);
    if (id && project === projectStore.currentPath) await openNote(id);
  }

  function handleReviewDraftEvent(event: Event) {
    const draftId = (event as CustomEvent<{ draftId?: string }>).detail?.draftId;
    const draft = durableDrafts.find((row) => row.id === draftId);
    if (draft) void recoverDurableDraft(draft);
  }

  onDestroy(() => {
    notesStore.isPanelOpen = false;
    window.removeEventListener('keydown', handleGlobalKeydown);
    window.removeEventListener('open-notes-graph', handleOpenGraphEvent);
    window.removeEventListener('kory-notes-open-target', handleOpenNoteTarget);
    window.removeEventListener('kory-notes-review-draft', handleReviewDraftEvent);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('resize', updateNarrow);
    cancelAutosave();
    void durableDraftBackup.flush();
    if (loadedProjectPath === projectStore.currentPath) {
      const action = draftExitAction({
        dirty: isDirty,
        autosaveEnabled: notesStore.settings.autosaveEnabled,
      });
      if (action === 'save') void saveCurrentNote();
      else if (action === 'hold') holdCurrentDraft();
    }
    if (previewRenderTimer) clearTimeout(previewRenderTimer);
    attachmentLoadGeneration++;
    attachmentUrlRegistry.clear();
    attachmentObjectUrls = {};
  });

  $effect(() => {
    if (
      !isDirty &&
      strandedDrafts.length === 0 &&
      draftBackupAcknowledgedVersion >= draftBackupEditVersion
    )
      return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  });

  $effect(() => {
    const projectPath = projectStore.currentPath;
    if (projectPath === loadedProjectPath) return;

    const previousProjectPath = loadedProjectPath;
    if (
      previousProjectPath !== undefined &&
      previousProjectPath !== null &&
      previousProjectPath !== projectPath &&
      isDirty &&
      currentNote
    ) {
      holdCurrentDraft(previousProjectPath);
      void durableDraftBackup.flush();
    }

    loadedProjectPath = projectPath;
    showVaultRestoreDialog = false;
    cancelAutosave();
    durableDraftBackup.abandonLocalIdentity();
    durableDrafts = [];
    durableDraftError = null;
    recoveredDraftRequiresExplicitSave = false;
    notesStore.beginProjectTransition();
    noteBasesStore.beginProjectTransition();
    if (projectPath && activeView === 'bases') void noteBasesStore.refresh();
    selectedCanvasId = null;
    lastOpenedNoteId = null;
    titleInput = '';
    folderInput = '';
    contentInput = '';
    tags = [];
    pinned = false;
    includeInContext = false;
    isDirty = false;
    baseRevision = null;
    saveState = 'idle';
    attachmentLoadGeneration++;
    attachmentUrlRegistry.clear();
    attachmentObjectUrls = {};

    if (projectPath) {
      // The store owns the single refresh path. Before mount this is a no-op;
      // setting isPanelOpen=true then starts it. Project changes while mounted
      // come through here and reuse the same catalog/folder/graph sequence.
      void notesStore.refreshOpenPanel();
      void refreshDurableDrafts(projectPath);
    }
  });

  // ── Sync editor when current note changes ─────────────────────────────────
  $effect(() => {
    const note = notesStore.currentNote;
    const id = note?.id ?? null;
    // Only hydrate the editor fields when switching to a *different* note.
    // updateNote() reassigns the currentNote object on every autosave, which
    // re-fires this effect. Re-hydrating then would overwrite in-progress edits
    // and yank the caret/scroll to the top/end while you type. Guarding on the
    // note id keeps the editor stable during saves of the note you're editing.
    if (id === lastOpenedNoteId) return;
    lastOpenedNoteId = id;
    editorIconMenu = null;
    if (note) {
      titleInput = note.title;
      folderInput = note.folderPath;
      contentInput = note.content;
      tags = [...(note.tags ?? [])];
      pinned = note.pinned;
      includeInContext = note.includeInContext;
      isDirty = false;
      baseRevision = note.revision;
      saveState = 'idle';
      recoveredDraftRequiresExplicitSave = false;
      startDurableDraftForCurrentNote();
      notesStore.clearConflict();
      if (note.tags.includes('canvas')) openCanvas(note.id);
      else activeView = note.format === 'html' ? 'preview' : 'editor';
    } else {
      if (activeView === 'preview') {
        // The Preview tab only exists for an open note. Keep the roving tab stop
        // and tabpanel label valid after deletion or a project transition.
        activeView = 'editor';
      }
      durableDraftBackup.abandonLocalIdentity();
    }
  });

  // ── Keyboard shortcuts ────────────────────────────────────────────────────
  function handleGlobalKeydown(e: KeyboardEvent) {
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      showQuickSwitcher = true;
      return;
    }
    if (e.key === 'Escape' && showEditorSettings) {
      e.preventDefault();
      showEditorSettings = false;
      void tick().then(() => settingsTriggerEl?.focus());
      return;
    }
    if (ctrl && e.key.toLowerCase() === 's') {
      if (activeView === 'canvas' || activeView === 'bases') return;
      e.preventDefault();
      void saveCurrentNote();
    }
  }

  // ── Note CRUD ─────────────────────────────────────────────────────────────
  function currentDraftSnapshot(): DurableDraftSnapshot {
    return {
      title: titleInput.trim() || 'Untitled',
      content: contentInput,
      folderPath: folderInput || '/',
      tags: [...tags],
      pinned,
      includeInContext,
      format: notesStore.currentNote?.format === 'html' ? 'html' : 'markdown',
    };
  }

  function startDurableDraftForCurrentNote(): void {
    const note = notesStore.currentNote;
    const projectPath = projectStore.currentPath;
    const revision = baseRevision ?? note?.revision;
    if (!note || !projectPath || !revision) {
      durableDraftBackup.abandonLocalIdentity();
      return;
    }
    durableDraftBackup.start({
      projectPath,
      noteId: note.id,
      baseRevision: revision,
      baseTitle: note.title,
    });
  }

  async function refreshDurableDrafts(projectPath = projectStore.currentPath): Promise<void> {
    if (!projectPath) {
      durableDrafts = [];
      return;
    }
    durableDraftsLoading = true;
    durableDraftError = null;
    try {
      const drafts = await listDurableNoteDrafts(projectPath);
      if (projectStore.currentPath === projectPath) durableDrafts = drafts;
    } catch (error) {
      if (projectStore.currentPath === projectPath) {
        durableDraftError =
          error instanceof Error ? error.message : 'Failed to load recovery drafts';
      }
    } finally {
      if (projectStore.currentPath === projectPath) durableDraftsLoading = false;
    }
  }

  function refreshDrafts(): void {
    strandedDrafts = draftRegistry.list();
  }

  function holdCurrentDraft(projectPath = loadedProjectPath): void {
    const note = notesStore.currentNote;
    if (!isDirty || !note || !projectPath) return;
    draftRegistry.set(noteDraftKey(projectPath, note.id), {
      projectPath,
      noteId: note.id,
      noteTitle: titleInput.trim() || note.title,
      title: titleInput,
      folderPath: folderInput,
      content: contentInput,
      tags: [...tags],
      pinned,
      includeInContext,
      revision: baseRevision,
    });
    refreshDrafts();
  }

  function restoreHeldDraft(projectPath: string | null, noteId: string): boolean {
    if (!projectPath) return false;
    const draft = draftRegistry.get(noteDraftKey(projectPath, noteId));
    if (!draft) return false;
    titleInput = draft.title;
    folderInput = draft.folderPath;
    contentInput = draft.content;
    tags = [...draft.tags];
    pinned = draft.pinned;
    includeInContext = draft.includeInContext;
    baseRevision = draft.revision;
    editVersion++;
    isDirty = true;
    saveState = 'dirty';
    draftRegistry.delete(noteDraftKey(projectPath, noteId));
    refreshDrafts();
    startDurableDraftForCurrentNote();
    durableDraftBackup.markEdited(currentDraftSnapshot());
    return true;
  }

  async function canLeaveCurrentNote(): Promise<boolean> {
    cancelAutosave();
    const action = draftExitAction({
      dirty: isDirty,
      autosaveEnabled: notesStore.settings.autosaveEnabled,
    });
    if (action === 'none') return true;
    if (!(await durableDraftBackup.flush())) {
      toastStore.error('The latest edit is not backed up yet. Retry before leaving this note.');
      return false;
    }
    if (action === 'hold') {
      holdCurrentDraft();
      return true;
    }
    return saveCurrentNote();
  }

  async function openNote(id: string) {
    if (notesStore.currentNote?.id !== id && !(await canLeaveCurrentNote())) return;
    const opened = await notesStore.fetchNote(id);
    if (!opened || notesStore.currentNote?.id !== id) return;
    await tick();
    restoreHeldDraft(projectStore.currentPath, id);
    recentNoteIds = [id, ...recentNoteIds.filter((noteId) => noteId !== id)].slice(0, 30);
    if (notesStore.currentNote?.tags.includes('canvas')) openCanvas(id);
    else activeView = notesStore.currentNote?.format === 'html' ? 'preview' : 'editor';
    if (isNarrow) showSidebar = false; // reveal the editor full-width on phones
  }

  async function createTemplate(templateId: string) {
    const template = NOTE_WORKSPACE_TEMPLATES.find((item) => item.id === templateId);
    if (!template || !(await canLeaveCurrentNote())) return;
    const note = await notesStore.createNote({ title: template.title, content: template.content, tags: [...template.tags], folderPath: '/work' });
    if (note) await openNote(note.id);
  }

  async function createNewNote(initialTitle = 'Untitled') {
    if (!(await canLeaveCurrentNote())) return;
    const note = await notesStore.createNote({
      title: initialTitle.trim() || 'Untitled',
      content: '',
      folderPath:
        notesStore.selectedFolder !== '/'
          ? notesStore.selectedFolder
          : (notesStore.settings.defaultFolderPath ?? '/'),
      tags: [],
      pinned: false,
      includeInContext: false,
    });
    if (note) {
      await notesStore.fetchNote(note.id);
      recentNoteIds = [note.id, ...recentNoteIds.filter((noteId) => noteId !== note.id)].slice(
        0,
        30,
      );
      activeView = 'editor';
      await tick();
      if (initialTitle === 'Untitled') {
        titleInputEl?.focus();
        titleInputEl?.select();
      } else {
        contentAreaEl?.focus();
      }
    }
  }

  async function toggleQuickSwitcherFavorite(noteId: string): Promise<void> {
    const catalogNote = notesStore.catalog.find((note) => note.id === noteId);
    if (!catalogNote) return;
    if (notesStore.currentNote?.id === noteId) {
      pinned = !pinned;
      scheduleAutosave();
      return;
    }
    await notesStore.updateNote(noteId, {
      pinned: !catalogNote.pinned,
      expectedRevision: catalogNote.revision,
    });
  }

  async function loadRecoveryTab(tab: NotesRecoveryTab): Promise<void> {
    const generation = ++recoveryGeneration;
    recoveryTab = tab;
    recoveryLoading = true;
    recoveryError = null;
    selectedRecoveryRevision = null;
    const noteId = notesStore.currentNote?.id;
    const trash = await notesStore.listTrashedNotes();
    const trashError = notesStore.error;
    const revisions = noteId ? await notesStore.listNoteRevisions(noteId) : [];
    const historyError = notesStore.error;
    if (generation !== recoveryGeneration) return;
    recoveryTrash = trash;
    recoveryRevisions = revisions;
    recoveryError = trashError ?? historyError;
    recoveryLoading = false;
  }

  function openRecovery(tab: NotesRecoveryTab): void {
    showRecoveryDialog = true;
    void loadRecoveryTab(tab === 'history' && !notesStore.currentNote ? 'trash' : tab);
  }

  async function selectRecoveryRevision(summary: NoteRevisionSummary): Promise<void> {
    const generation = ++recoveryGeneration;
    recoveryLoading = true;
    recoveryError = null;
    selectedRecoveryRevision = await notesStore.getNoteRevision(summary.noteId, summary.revision);
    if (generation !== recoveryGeneration) return;
    recoveryError = notesStore.error;
    recoveryLoading = false;
  }

  async function restoreRecoveryRevision(summary: NoteRevisionSummary): Promise<void> {
    if (!(await canLeaveCurrentNote())) return;
    const current = notesStore.currentNote;
    if (!current || current.id !== summary.noteId) {
      recoveryError = 'That note is no longer open. Reopen History before restoring.';
      return;
    }
    const restored = await notesStore.restoreNoteRevision(
      summary.noteId,
      summary.revision,
      current.revision,
    );
    if (!restored) {
      recoveryError = notesStore.error;
      return;
    }
    lastOpenedNoteId = null;
    await notesStore.fetchNote(restored.id);
    await tick();
    await loadRecoveryTab('history');
  }

  async function restoreTrashedRecoveryNote(note: TrashedNote): Promise<void> {
    const restored = await notesStore.restoreTrashedNote(note);
    if (!restored) {
      recoveryError = notesStore.error;
      return;
    }
    await loadRecoveryTab('trash');
  }

  async function saveCurrentNote(
    expectedRevision = baseRevision ?? undefined,
    restoreDeletedSource = false,
  ): Promise<boolean> {
    cancelAutosave();
    const note = notesStore.currentNote;
    if (!note) return true;
    if (!isDirty && !notesStore.conflict) return true;
    if (overNoteBudget) {
      saveState = 'error';
      return false;
    }
    if (savePromise) {
      const pending = savePromise;
      const success = await pending;
      if (!success) return false;
      return isDirty && !notesStore.conflict ? saveCurrentNote() : true;
    }
    if (!(await durableDraftBackup.flush())) {
      saveState = 'error';
      toastStore.error('The latest edit could not be backed up. Retry before saving.');
      return false;
    }

    const version = editVersion;
    const backedUpEditVersion = durableDraftBackup.status.editVersion;
    const draft = {
      title: titleInput.trim() || 'Untitled',
      content: contentInput,
      folderPath: folderInput || '/',
      tags: [...tags],
      pinned,
      includeInContext,
      expectedRevision,
      ...(restoreDeletedSource ? { restoreDeletedSource: true } : {}),
    };
    saveState = 'saving';
    savePromise = notesStore
      .updateNote(note.id, draft)
      .then(async (updated) => {
        if (!updated) {
          saveState = notesStore.conflict ? 'conflict' : 'error';
          return false;
        }
        await durableDraftBackup.afterAuthoritativeSave(
          backedUpEditVersion,
          updated.revision,
          currentDraftSnapshot(),
        );
        baseRevision = updated.revision;
        recoveredDraftRequiresExplicitSave = false;
        if (isCurrentDraftVersion(version, editVersion)) {
          isDirty = false;
          saveState = 'saved';
          const projectPath = projectStore.currentPath;
          if (projectPath) {
            draftRegistry.delete(noteDraftKey(projectPath, note.id));
            refreshDrafts();
          }
        } else {
          saveState = 'dirty';
        }
        if (activeView === 'graph') await notesStore.fetchGraph();
        void refreshDurableDrafts();
        return true;
      })
      .finally(() => {
        savePromise = null;
      });
    return savePromise;
  }

  async function deleteCurrentNote(e?: MouseEvent) {
    const note = notesStore.currentNote;
    if (!note) return;
    // Shift-click bypasses confirmation (power-user escape hatch).
    if (!e?.shiftKey) {
      const dirtyWarning = isDirty ? ' Unsaved changes will remain available in Draft recovery.' : '';
      notePendingDelete = note;
      notePendingDeleteWarning = dirtyWarning;
      showDeleteConfirm = true;
      return;
    }
    await performDeleteCurrentNote(note);
  }

  /** Performs the actual deletion after the confirmation dialog is accepted. */
  async function performDeleteCurrentNote(note: NoteWithLinks): Promise<void> {
    cancelAutosave();
    if (savePromise) await savePromise;
    if (isDirty && !(await durableDraftBackup.flush())) {
      toastStore.error('The latest edit is not backed up yet. Retry before moving this note.');
      return;
    }
    const current = notesStore.currentNote;
    if (!current || current.id !== note.id) return;
    const deleted = await notesStore.deleteNote(current.id, current.revision);
    if (!deleted) return;
    const projectPath = projectStore.currentPath;
    if (projectPath) {
      draftRegistry.delete(noteDraftKey(projectPath, current.id));
      refreshDrafts();
      void refreshDurableDrafts(projectPath);
    }
  }

  // ── Tags ──────────────────────────────────────────────────────────────────
  // Shared with the tab-bar tag menu; the editor child owns its own copy for
  // the inline tag input (which also clears tagsInput).
  function addTag(t: string) {
    const clean = t.trim().toLowerCase().replace(/\s+/g, '-');
    if (clean && !tags.includes(clean)) {
      tags = [...tags, clean];
      scheduleAutosave();
    }
  }

  // ── Autosave ──────────────────────────────────────────────────────────────
  function cancelAutosave() {
    if (autosaveTimer) clearTimeout(autosaveTimer);
    autosaveTimer = null;
  }

  function scheduleAutosave() {
    isDirty = true;
    editVersion++;
    saveState = 'dirty';
    try {
      durableDraftBackup.markEdited(currentDraftSnapshot());
    } catch (error) {
      draftBackupState = 'error';
      draftBackupError = error instanceof Error ? error.message : 'Draft backup could not start';
    }
    cancelAutosave();
    const delay = autosaveDelayForDraft({
      enabled: notesStore.settings.autosaveEnabled && !recoveredDraftRequiresExplicitSave,
      overBudget: overNoteBudget,
      delayMs: notesStore.settings.autosaveDelayMs,
    });
    if (delay === null) return;
    autosaveTimer = setTimeout(() => {
      void saveCurrentNote();
    }, delay);
  }

  // ── Graph view ────────────────────────────────────────────────────────────
  async function switchToGraph() {
    activeView = 'graph';
    await notesStore.fetchGraph();
  }

  function handleGraphNodeClick(noteId: string) {
    activeView = 'editor';
    void openNote(noteId);
  }

  function switchToCanvas() {
    activeView = 'canvas';
  }

  const viewOrder = ['editor', 'preview', 'bases', 'graph', 'network', 'review', 'canvas'] as const;
  function handleViewTabKeydown(event: KeyboardEvent, current: (typeof viewOrder)[number]) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const available = viewOrder.filter((view) => view !== 'preview' || Boolean(currentNote));
    const currentIndex = Math.max(0, available.indexOf(current));
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? available.length - 1
          : (currentIndex + (event.key === 'ArrowRight' ? 1 : -1) + available.length) %
            available.length;
    const next = available[nextIndex];
    activeView = next;
    if (next === 'graph') void notesStore.fetchGraph();
    void tick().then(() => document.getElementById(`notes-tab-${next}`)?.focus());
  }

  function handleCanvasOpenNote(noteId: string) {
    activeView = 'editor';
    void openNote(noteId);
  }

  function handleBaseOpenNote(noteId: string) {
    activeView = 'editor';
    void openNote(noteId);
  }

  // ── Attachment helpers ─────────────────────────────────────────────────────
  /** Flip a note between markdown and HTML format (persisted immediately). */
  async function toggleNoteFormat() {
    const note = notesStore.currentNote;
    if (!note) return;
    if (!(await canLeaveCurrentNote())) return;
    const next = note.format === 'html' ? 'markdown' : 'html';
    const updated = await notesStore.updateNote(note.id, {
      format: next,
      expectedRevision: baseRevision ?? note.revision,
    });
    if (updated) {
      baseRevision = updated.revision;
      activeView = next === 'html' ? 'preview' : 'editor';
    }
  }

  async function deleteNoteAttachment(attachment: NoteAttachment): Promise<void> {
    const note = notesStore.currentNote;
    if (!note) return;
    const deleted = await notesStore.deleteAttachment(note.id, attachment.id);
    if (!deleted) return;
    attachmentLoadErrors.delete(attachment.id);
    attachmentLoadErrors = new Set(attachmentLoadErrors);
  }

  async function handleImportFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || !(await canLeaveCurrentNote())) return;
    const imported = await notesStore.importNoteFile(file);
    if (imported) await openNote(imported.id);
  }

  async function handleVaultRestored(_result: VaultRestoreResult): Promise<void> {
    await Promise.all([notesStore.refreshOpenPanel(), noteBasesStore.refresh()]);
    if (projectStore.currentPath) await refreshDurableDrafts(projectStore.currentPath);
    toastStore.success('The verified vault is now available in Notes');
  }

  async function openVaultRestore(): Promise<void> {
    if (vaultRestoreComponentLoading) return;
    showVaultRestoreDialog = true;
    if (NotesVaultRestoreComponent) return;
    vaultRestoreComponentLoading = true;
    try {
      NotesVaultRestoreComponent = (await import('./NotesVaultRestoreDialog.svelte')).default;
    } catch (error) {
      showVaultRestoreDialog = false;
      toastStore.error(
        error instanceof Error ? error.message : 'Could not open the vault restore inspector',
      );
    } finally {
      vaultRestoreComponentLoading = false;
    }
  }

  function loadRemoteNote() {
    const remote = notesStore.conflict?.remote;
    if (!remote) return;
    notesStore.currentNote = remote;
    titleInput = remote.title;
    folderInput = remote.folderPath;
    contentInput = remote.content;
    tags = [...remote.tags];
    pinned = remote.pinned;
    includeInContext = remote.includeInContext;
    baseRevision = remote.revision;
    isDirty = false;
    editVersion++;
    saveState = 'idle';
    notesStore.clearConflict();
    notesStore.clearError();
  }

  function keepLocalNote() {
    const revision = notesStore.conflict?.remote.revision;
    if (revision === undefined) return;
    const restoreDeletedSource = notesStore.conflict?.sourceDeleted === true;
    notesStore.clearConflict();
    notesStore.clearError();
    void saveCurrentNote(revision, restoreDeletedSource);
  }

  async function retryCurrentAction() {
    if (notesStore.failedOperation?.kind === 'save-note') {
      await saveCurrentNote();
      return;
    }
    await notesStore.retryFailedOperation();
  }

  async function recoverStrandedDraft() {
    const draft = strandedDraft;
    if (!draft) return;

    const selection = await selectProjectNavigation(draft.projectPath);
    if (!selection.ok) {
      toastStore.error(selection.error);
      return;
    }
    // Let the project-transition effect clear the previous view before asking
    // for the note under the restored project header.
    await tick();
    await notesStore.fetchNote(draft.noteId);
    await tick();
    const remote = notesStore.currentNote;
    if (!remote || remote.id !== draft.noteId) {
      toastStore.error('The original note could not be reopened. The draft is still held here.');
      return;
    }

    titleInput = draft.title;
    folderInput = draft.folderPath;
    contentInput = draft.content;
    tags = [...draft.tags];
    pinned = draft.pinned;
    includeInContext = draft.includeInContext;
    baseRevision = draft.revision ?? remote.revision;
    editVersion++;
    isDirty = true;
    saveState = 'dirty';
    activeView = 'editor';
    draftRegistry.delete(noteDraftKey(draft.projectPath, draft.noteId));
    refreshDrafts();
    startDurableDraftForCurrentNote();
    durableDraftBackup.markEdited(currentDraftSnapshot());
    toastStore.info(`Recovered the unsaved draft for ${draft.noteTitle}`);
  }

  function discardStrandedDraft() {
    if (!strandedDraft) return;
    if (!confirm(`Discard the unsaved draft for "${strandedDraft.noteTitle}"?`)) return;
    draftRegistry.delete(noteDraftKey(strandedDraft.projectPath, strandedDraft.noteId));
    refreshDrafts();
    toastStore.info('Discarded the held draft');
  }

  async function copyDurableDraftToNewNote(draft: NoteDraft): Promise<void> {
    if (!(await canLeaveCurrentNote())) return;
    const copy = await notesStore.createNote({
      title: `${draft.title || draft.baseTitle} (recovered)`,
      content: draft.content,
      folderPath: draft.folderPath || '/',
      tags: [...draft.tags],
      pinned: draft.pinned,
      includeInContext: draft.includeInContext,
      format: draft.format,
    });
    if (!copy) return;
    try {
      await discardDurableNoteDraft(projectStore.currentPath!, draft);
    } catch {
      // A duplicate recovery entry is preferable to losing the copied note.
    }
    await notesStore.fetchNote(copy.id);
    await refreshDurableDrafts();
    toastStore.success('Recovered the draft as a new note');
  }

  async function recoverDurableDraft(summary: NoteDraftSummary): Promise<void> {
    const projectPath = projectStore.currentPath;
    if (!projectPath || !(await canLeaveCurrentNote())) return;
    durableDraftsLoading = true;
    durableDraftError = null;
    try {
      const draft = await getDurableNoteDraft(projectPath, summary.id);
      if (draft.state === 'orphaned' || draft.state === 'trashed') {
        await copyDurableDraftToNewNote(draft);
        return;
      }
      if (
        draft.state === 'conflict' &&
        !confirm(
          'This draft was based on an older revision. Open it for review? Nothing is overwritten until you explicitly press Save.',
        )
      ) {
        return;
      }
      const opened = await notesStore.fetchNote(draft.noteId);
      const remote = opened ? notesStore.currentNote : null;
      if (!remote || remote.id !== draft.noteId) {
        await copyDurableDraftToNewNote({ ...draft, state: 'orphaned' });
        return;
      }
      titleInput = draft.title;
      folderInput = draft.folderPath;
      contentInput = draft.content;
      tags = [...draft.tags];
      pinned = draft.pinned;
      includeInContext = draft.includeInContext;
      notesStore.currentNote = { ...remote, format: draft.format };
      baseRevision = remote.revision;
      editVersion++;
      isDirty = true;
      recoveredDraftRequiresExplicitSave = true;
      saveState = draft.state === 'conflict' ? 'conflict' : 'dirty';
      activeView = 'editor';
      durableDraftBackup.attachRecovered(
        {
          projectPath,
          noteId: draft.noteId,
          baseRevision: draft.baseRevision,
          baseTitle: draft.baseTitle,
        },
        draft,
      );
      toastStore.info(
        draft.state === 'conflict'
          ? 'Opened the older draft for review. Explicit Save is required'
          : 'Opened the backed up draft. Explicit Save is required',
      );
    } catch (error) {
      durableDraftError = error instanceof Error ? error.message : 'Failed to recover draft';
    } finally {
      durableDraftsLoading = false;
    }
  }

  async function discardDurableDraft(summary: NoteDraftSummary): Promise<void> {
    const projectPath = projectStore.currentPath;
    if (!projectPath || !confirm(`Discard the backed-up draft for "${summary.title}"?`)) return;
    try {
      await discardDurableNoteDraft(projectPath, summary);
      if (durableDraftBackup.status.draftId === summary.id) {
        durableDraftBackup.abandonLocalIdentity();
        startDurableDraftForCurrentNote();
      }
      await refreshDurableDrafts(projectPath);
      toastStore.info('Discarded the recovery draft');
    } catch (error) {
      durableDraftError = error instanceof Error ? error.message : 'Failed to discard draft';
    }
  }


</script>

{#if editorIconMenu && currentNote && (activeView === 'editor' || activeView === 'preview')}
  {#key `${currentNote.id}:${editorIconMenu.x}:${editorIconMenu.y}`}
  <NoteIconContextMenu noteId={currentNote.id} icon={currentNote.icon} {...editorIconMenu}
    onclose={() => (editorIconMenu = null)} />
  {/key}
{/if}

<div class="notes-workspace relative flex h-full min-h-0 min-w-0" style="background: var(--color-surface-1);">
  <NotesQuickSwitcher
    open={showQuickSwitcher}
    notes={notesStore.catalog}
    recentIds={recentNoteIds}
    favoriteIds={quickSwitcherFavoriteIds}
    onOpen={(noteId) => void openNote(noteId)}
    onCreate={(exactTitle) => void createNewNote(exactTitle)}
    onToggleFavorite={(noteId) => void toggleQuickSwitcherFavorite(noteId)}
    onClose={() => (showQuickSwitcher = false)}
  />
  <NotesRecoveryDialog
    open={showRecoveryDialog}
    initialTab={recoveryTab}
    {currentNote}
    trash={recoveryTrash}
    revisions={recoveryRevisions}
    loading={recoveryLoading}
    error={recoveryError}
    selectedRevision={selectedRecoveryRevision}
    onSelectRevision={(revision) => void selectRecoveryRevision(revision)}
    onRestoreRevision={(revision) => void restoreRecoveryRevision(revision)}
    onRestoreTrash={(note) => void restoreTrashedRecoveryNote(note)}
    onClose={() => {
      recoveryGeneration++;
      showRecoveryDialog = false;
    }}
  />
  {#if NotesVaultRestoreComponent}
    <NotesVaultRestoreComponent
      open={showVaultRestoreDialog}
      projectPath={projectStore.currentPath}
      onClose={() => (showVaultRestoreDialog = false)}
      onRestored={handleVaultRestored}
    />
  {/if}
  {#if isNarrow && showSidebar}
    <!-- Tap-outside backdrop to dismiss the note-list overlay on phones -->
    <button
      type="button"
      class="absolute inset-0 z-20 bg-black/40"
      aria-label="Close note list"
      onclick={() => (showSidebar = false)}
    ></button>
  {/if}
  {#if appearanceEditor}
    <NoteAppearanceEditor
      target={appearanceEditor.target}
      emoji={storedAppearance(appearanceEditor.target).emoji}
      color={storedAppearance(appearanceEditor.target).color}
      x={appearanceEditor.x}
      y={appearanceEditor.y}
      onSave={(update) => saveAppearanceUpdate(appearanceEditor!.target, update)}
      onClose={() => (appearanceEditor = null)}
    />
  {/if}
  <!-- ── Left sidebar ──────────────────────────────────────────────────────── -->
  <NotesListSidebar
    {isNarrow}
    visible={showSidebar}
    bind:settingsTriggerEl
    {showEditorSettings}
    {vaultRestoreComponentLoading}
    onCreateNote={() => void createNewNote()}
    onOpenNote={(id) => void openNote(id)}
    onOpenTrash={() => openRecovery('trash')}
    onOpenQuickSwitcher={() => (showQuickSwitcher = true)}
    onOpenVaultRestore={() => void openVaultRestore()}
    onImportFile={handleImportFile}
    onToggleSettings={() => {
      showEditorSettings = !showEditorSettings;
      if (showEditorSettings) void tick().then(() => settingsCloseEl?.focus());
    }}
    onOpenGraph={switchToGraph}
    onAppearanceEdit={openAppearanceEditor}
  />

  <!-- ── Main area ───────────────────────────────────────────────────────────── -->
  <div class="flex-1 min-h-0 min-w-0 flex flex-col">
    <div class="flex shrink-0 items-center px-4 pt-3 pb-2">
      <SettingsScopeBar projectLabel="Project" showProjectName />
    </div>
    <!-- Tab bar -->
    <div
      class="flex flex-wrap items-center gap-1 px-4 py-2 border-b shrink-0"
      style="border-color: var(--color-border); background: var(--color-surface-0);"
    >
      {#if isNarrow}
        <button
          type="button"
          class="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="background: var(--color-surface-3); color: var(--color-text-primary);"
          onclick={() => (showSidebar = !showSidebar)}
          aria-label="Toggle note list"
        >
          <StickyNote size={13} />
          Notes
        </button>
      {/if}
      <div class="w-44 shrink-0">
        <KorySelect compact label="Create from template" value="" options={NOTE_WORKSPACE_TEMPLATES.map((template) => ({ value: template.id, label: template.label }))} onchange={(value) => void createTemplate(value)} />
      </div>
      <div class="flex min-w-0 max-w-full overflow-x-auto items-center gap-1" role="tablist" aria-label="Notes views">
        <button
          id="notes-tab-editor"
          type="button"
          role="tab"
          aria-selected={activeView === 'editor'}
          aria-controls="notes-view-panel"
          tabindex={activeView === 'editor' ? 0 : -1}
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="
          background: {activeView === 'editor' ? 'var(--color-surface-3)' : 'transparent'};
          color: {activeView === 'editor'
            ? 'var(--color-text-primary)'
            : 'var(--color-text-muted)'};
        "
          onclick={() => {
            activeView = 'editor';
          }}
          onkeydown={(event) => handleViewTabKeydown(event, 'editor')}
        >
          <FileText size={12} />
          Editor
        </button>
        {#if currentNote}
          <button
            id="notes-tab-preview"
            type="button"
            role="tab"
            aria-selected={activeView === 'preview'}
            aria-controls="notes-view-panel"
            tabindex={activeView === 'preview' ? 0 : -1}
            class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
            style="background: {activeView === 'preview'
              ? 'var(--color-surface-3)'
              : 'transparent'}; color: {activeView === 'preview'
              ? 'var(--color-text-primary)'
              : 'var(--color-text-muted)'};"
            onclick={() => {
              activeView = 'preview';
            }}
            onkeydown={(event) => handleViewTabKeydown(event, 'preview')}
            title={currentNote.format === 'html'
              ? 'Sandboxed HTML preview'
              : 'Rendered Markdown preview'}
          >
            <Eye size={12} />
            Preview
          </button>
        {/if}
        <button
          id="notes-tab-bases"
          type="button"
          role="tab"
          aria-selected={activeView === 'bases'}
          aria-controls="notes-view-panel"
          tabindex={activeView === 'bases' ? 0 : -1}
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="background: {activeView === 'bases'
            ? 'var(--color-surface-3)'
            : 'transparent'}; color: {activeView === 'bases'
            ? 'var(--color-text-primary)'
            : 'var(--color-text-muted)'};"
          onclick={() => (activeView = 'bases')}
          onkeydown={(event) => handleViewTabKeydown(event, 'bases')}
        >
          <Table2 size={12} />
          Bases
        </button>
        <button
          id="notes-tab-graph"
          type="button"
          role="tab"
          aria-selected={activeView === 'graph'}
          aria-controls="notes-view-panel"
          tabindex={activeView === 'graph' ? 0 : -1}
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="
          background: {activeView === 'graph' ? 'var(--color-surface-3)' : 'transparent'};
          color: {activeView === 'graph' ? 'var(--color-text-primary)' : 'var(--color-text-muted)'};
        "
          onclick={switchToGraph}
          onkeydown={(event) => handleViewTabKeydown(event, 'graph')}
        >
          <Share2 size={12} />
          Graph
        </button>
        <button
          id="notes-tab-network"
          type="button"
          role="tab"
          aria-selected={activeView === 'network'}
          aria-controls="notes-view-panel"
          tabindex={activeView === 'network' ? 0 : -1}
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="background: {activeView === 'network'
            ? 'var(--color-surface-3)'
            : 'transparent'}; color: {activeView === 'network'
            ? 'var(--color-text-primary)'
            : 'var(--color-text-muted)'};"
          onclick={() => (activeView = 'network')}
          onkeydown={(event) => handleViewTabKeydown(event, 'network')}
        >
          <Share2 size={12} />
          Network
        </button>
        <button
          id="notes-tab-review"
          type="button"
          role="tab"
          aria-selected={activeView === 'review'}
          aria-controls="notes-view-panel"
          tabindex={activeView === 'review' ? 0 : -1}
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="background: {activeView === 'review'
            ? 'var(--color-surface-3)'
            : 'transparent'}; color: {activeView === 'review'
            ? 'var(--color-text-primary)'
            : 'var(--color-text-muted)'};"
          onclick={() => (activeView = 'review')}
          onkeydown={(event) => handleViewTabKeydown(event, 'review')}
        >
          <ClipboardCheck size={12} />
          Review
          {#if reviewCount > 0}
            <span
              class="rounded-full px-1.5 text-[11px] tabular-nums"
              style="background: rgba(var(--color-accent-rgb), 0.18); color: var(--color-accent);"
              >{reviewCount}</span
            >
          {/if}
        </button>
        <button
          id="notes-tab-canvas"
          type="button"
          role="tab"
          aria-selected={activeView === 'canvas'}
          aria-controls="notes-view-panel"
          tabindex={activeView === 'canvas' ? 0 : -1}
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="
          background: {activeView === 'canvas' ? 'var(--color-surface-3)' : 'transparent'};
          color: {activeView === 'canvas'
            ? 'var(--color-text-primary)'
            : 'var(--color-text-muted)'};
        "
          onclick={switchToCanvas}
          onkeydown={(event) => handleViewTabKeydown(event, 'canvas')}
        >
          <LayoutGrid size={12} />
          Canvas
        </button>
      </div>

      {#if (activeView === 'editor' || activeView === 'preview') && currentNote}
        <!-- Note actions -->
        <div class="ml-auto flex flex-wrap items-center gap-1">
          <button type="button" class="rounded-lg p-1.5 hover:bg-[var(--color-surface-3)]"
            aria-label="Customize note icon" title="Customize note icon"
            onclick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              editorIconMenu = { x: rect.left, y: rect.bottom + 6 };
            }} oncontextmenu={openEditorIconMenu}><NoteIcon icon={currentNote.icon} size={15} /></button>
          <button type="button" class="rounded-lg px-2 py-1 text-xs text-[var(--color-accent)] hover:bg-[var(--color-surface-3)]" onclick={() => askAgent(`Investigate note "${currentNote!.title}" [${currentNote!.id}] at revision ${currentNote!.revision}. Retrieve focused evidence, cite revisions, and follow Notes permissions for any edits.`)}>Ask agent</button>
          <!-- Format toggle: HTML notes render charts/diagrams in the sandboxed preview -->
          <button
            type="button"
            class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: {currentNote.format === 'html'
              ? 'var(--color-accent)'
              : 'var(--color-text-muted)'};"
            onclick={() => void toggleNoteFormat()}
            title={currentNote.format === 'html'
              ? 'Convert to Markdown note'
              : 'Convert to HTML note (renders HTML+CSS)'}
          >
            <Code2 size={12} />
            <span class="text-[11px]">{currentNote.format === 'html' ? 'HTML' : 'MD'}</span>
          </button>

          {#if currentNote.format === 'html'}
            <button
              type="button"
              class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
              style="color: var(--color-text-muted);"
              onclick={() => (activeView = activeView === 'preview' ? 'editor' : 'preview')}
              title={activeView === 'preview' ? 'Edit HTML source' : 'Render preview'}
            >
              {activeView === 'preview' ? 'Edit' : 'Preview'}
            </button>
          {/if}

          <button
            type="button"
            class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: var(--color-text-muted);"
            onclick={() => openRecovery('history')}
            title="Saved revision history"
          >
            <History size={12} />
            <span class="text-[11px]">History</span>
          </button>

          <button
            type="button"
            class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: var(--color-text-muted);"
            onclick={() => void notesStore.exportNote(currentNote.id)}
            title="Export this note"
          >
            <Download size={12} />
            <span class="text-[11px]">Export</span>
          </button>

          <!-- Tag picker: quick selection of tags already used in this workspace. -->
          <div class="relative">
            <button
              type="button"
              class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
              style="color: {showTagMenu || tags.length > 0
                ? 'var(--color-accent)'
                : 'var(--color-text-muted)'};"
              onclick={() => (showTagMenu = !showTagMenu)}
              title="Choose tags"
            >
              <Tag size={12} />
              <span class="text-[11px]">{tags.length ? `Tags (${tags.length})` : 'Tags'}</span>
            </button>
            {#if showTagMenu}
              <div
                class="absolute right-0 top-full z-30 mt-1 min-w-40 rounded-lg border p-1 shadow-xl"
                style="background: var(--color-surface-2); border-color: var(--color-border);"
              >
                {#each availableTags as tag (tag)}
                  <button
                    type="button"
                    class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-[var(--color-surface-3)]"
                    style="color: var(--color-text-secondary);"
                    onclick={() => {
                      addTag(tag);
                      scheduleAutosave();
                      showTagMenu = false;
                    }}
                  >
                    <Tag size={11} />
                    {tag}
                  </button>
                {:else}
                  <span class="block px-2 py-1.5 text-xs" style="color: var(--color-text-muted);">
                    Add a tag below
                  </span>
                {/each}
              </div>
            {/if}
          </div>

          <!-- Pin toggle -->
          <button
            type="button"
            class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: {pinned ? 'var(--color-accent)' : 'var(--color-text-muted)'};"
            onclick={() => {
              pinned = !pinned;
              scheduleAutosave();
            }}
            title={pinned
              ? 'Unpin from the top of the Notes list'
              : 'Pin near the top of the Notes list (does not add agent context)'}
            aria-pressed={pinned}
          >
            {#if pinned}<Pin size={12} />{:else}<PinOff size={12} />{/if}
            <span class="text-[11px]">{pinned ? 'Pinned' : 'Pin'}</span>
          </button>

          <!-- Include in context toggle -->
          <button
            type="button"
            class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: {includeInContext ? 'var(--color-accent)' : 'var(--color-text-muted)'};"
            onclick={() => {
              includeInContext = !includeInContext;
              scheduleAutosave();
            }}
            title={includeInContext ? 'Remove from agent context' : 'Include in agent context'}
            aria-pressed={includeInContext}
          >
            <BookOpen size={12} />
            <span class="text-[11px]">{includeInContext ? 'In context' : 'Add to context'}</span>
          </button>

          <!-- Save -->
          <button
            type="button"
            class="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors"
            style="
              background: {isDirty ? 'var(--color-accent)' : 'var(--color-surface-3)'};
              color: {isDirty ? 'var(--color-on-accent)' : 'var(--color-text-muted)'};
            "
            onclick={() => void saveCurrentNote()}
            title="Save ({formatShortcut('Mod+S')})"
            disabled={saveState === 'saving' || overNoteBudget}
          >
            {#if saveState === 'saving'}<LoaderCircle size={12} class="animate-spin" /> Saving…{:else if !isDirty}<Check
                size={12}
              /> Saved{:else}<Save size={12} /> Save{/if}
          </button>

          <!-- Delete -->
          <button
            type="button"
            class="p-1.5 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: var(--color-text-muted);"
            onclick={(event) => void deleteCurrentNote(event)}
            title="Move note to Trash"
            aria-label="Move note to Trash"
          >
            <Trash2 size={12} />
          </button>
        </div>
      {/if}
    </div>

    <NotesStatusBanners
      {strandedDrafts}
      {durableDrafts}
      {durableDraftsLoading}
      {durableDraftError}
      currentNoteId={currentNote?.id}
      {activeView}
      {overNoteBudget}
      overBudgetBy={contentBytes - noteByteLimit}
      onRecoverStranded={() => void recoverStrandedDraft()}
      onDiscardStranded={discardStrandedDraft}
      onRecoverDurable={(summary) => void recoverDurableDraft(summary)}
      onDiscardDurable={(summary) => void discardDurableDraft(summary)}
      onRefreshDurable={() => void refreshDurableDrafts()}
      onAcceptDeletion={(event) => void deleteCurrentNote(event)}
      onLoadRemote={loadRemoteNote}
      onKeepLocal={keepLocalNote}
      onRetry={() => void retryCurrentAction()}
    />


    {#snippet noteEditor()}
      <NotesNoteEditor
        {currentNote}
        bind:titleInput
        bind:folderInput
        bind:contentInput
        bind:tags
        {isDirty}
        {draftBackupState}
        {draftBackupError}
        {contentBytes}
        {noteByteLimit}
        attachmentUrls={attachmentObjectUrls}
        {attachmentLoadErrors}
        bind:titleInputEl
        bind:contentAreaEl
        onEdit={scheduleAutosave}
        onIconMenuAt={(x, y) => (editorIconMenu = { x, y })}
        onIconContextMenu={openEditorIconMenu}
        onAppearanceEdit={openAppearanceEditor}
        onDeleteAttachment={(attachment) => void deleteNoteAttachment(attachment)}
        onRetryAttachmentLoad={() => void loadAttachmentUrls()}
        onOpenNote={(id) => void openNote(id)}
        onOpenCanvas={openCanvas}
        onShowBases={() => (activeView = 'bases')}
        onCreateNote={() => void createNewNote()}
        onOpenQuickSwitcher={() => (showQuickSwitcher = true)}
      />
    {/snippet}

    {#snippet networkView()}
      {#key projectStore.currentPath}
        <NotesNetworkWorkspace
          projectPath={projectStore.currentPath}
          onOpenNote={openNote}
        />
      {/key}
    {/snippet}

    <!-- Content -->
    <NotesViewHost
      {activeView}
      {currentNote}
      {htmlPreview}
      {markdownPreview}
      {NotesBasesComponent}
      {basesComponentError}
      onLoadBases={loadBasesComponent}
      {NotesCanvasComponent}
      {canvasComponentError}
      onLoadCanvas={loadCanvasComponent}
      {NotesGraphComponent}
      {graphComponentError}
      onLoadGraph={loadGraphComponent}
      {selectedCanvasId}
      {networkView}
      onOpenNote={openNote}
      onOpenNetwork={() => (activeView = 'network')}
      onPendingCount={(count) => (reviewCount = count)}
      onBaseOpenNote={handleBaseOpenNote}
      onCanvasOpenNote={handleCanvasOpenNote}
      onGraphNodeClick={handleGraphNodeClick}
      onOpenCanvas={openCanvas}
      onAskAgent={askAgent}
      {noteEditor}
    />
  </div>

  {#if showEditorSettings}
    <NotesEditorSettings
      bind:closeEl={settingsCloseEl}
      onClose={() => {
        showEditorSettings = false;
        void tick().then(() => settingsTriggerEl?.focus());
      }}
    />
  {/if}
</div>

<style>
  .notes-workspace { container: notes / inline-size; }
</style>

{#if showDeleteConfirm && notePendingDelete}
  <ConfirmDialog
    open={showDeleteConfirm}
    title="Move to Trash"
    message={`Move "${notePendingDelete.title}" to Trash? You can restore it later.${notePendingDeleteWarning}`}
    confirmLabel="Move to Trash"
    cancelLabel="Cancel"
    variant="danger"
    onConfirm={() => {
      const note = notePendingDelete;
      showDeleteConfirm = false;
      notePendingDelete = null;
      if (note) void performDeleteCurrentNote(note);
    }}
    onCancel={() => {
      showDeleteConfirm = false;
      notePendingDelete = null;
    }}
  />
{/if}
