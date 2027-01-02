<script lang="ts">
  import { receiveNoteTargets } from '$lib/utils/note-target-handoff';
  import type { NoteLinkTarget } from '$lib/utils/kory-link-favicon';
  import { onMount, onDestroy, tick, type Component } from 'svelte';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import Save from 'lucide-svelte/icons/save';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import SettingsScopeBar from './settings/SettingsScopeBar.svelte';
  import '$lib/styles/document.css';
  import { notesStore } from '$lib/stores/notes.svelte';
  import { theme } from '$lib/stores/theme.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import { apiFetch } from '$lib/api.svelte';
  import { projectDisplayName, projectStore } from '$lib/stores/project.svelte';
  import { noteBasesStore } from '$lib/stores/note-bases.svelte';
  import { NOTE_WORKSPACE_TEMPLATES } from '@koryphaios/shared';
  import { selectProjectNavigation } from '$lib/utils/project-navigation';
  import NotesQuickSwitcher from './NotesQuickSwitcher.svelte';
  import NotesRecoveryDialog, { type NotesRecoveryTab } from './NotesRecoveryDialog.svelte';
  import NoteIconContextMenu from './NoteIconContextMenu.svelte';
  import NoteAppearanceEditor, { type NoteAppearanceTarget, type NoteAppearanceUpdate } from './NoteAppearanceEditor.svelte';
  import NotesListSidebar from './notes/NotesListSidebar.svelte';
  import NotesStatusBanners from './notes/NotesStatusBanners.svelte';
  import NotesNoteEditor from './notes/NotesNoteEditor.svelte';
  import NotesNetworkWorkspace from './NotesNetworkWorkspace.svelte';
  import NotesViewHost from './notes/NotesViewHost.svelte';
  import NotesTabBar from './notes/NotesTabBar.svelte';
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
  let editorIconMenu = $state<{ x: number; y: number } | null>(null);
  function openEditorIconMenu(event: MouseEvent): void {
    event.preventDefault();
    editorIconMenu = { x: event.clientX, y: event.clientY };
  }
  let availableTags = $derived(
    notesStore.allTags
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
  let { embedded = false, active = true }: { embedded?: boolean; active?: boolean } = $props();
  let panelEl: HTMLDivElement;
  let isNarrow = $state(false);
  let showSidebar = $state(true);
  let showEditorSettings = $state(false);
  let settingsTriggerEl = $state<HTMLButtonElement | undefined>(undefined);
  let settingsCloseEl = $state<HTMLButtonElement | undefined>(undefined);
  let attachmentObjectUrls = $state<Record<string, string>>({});
  let loadedProjectPath = $state<string | null | undefined>(undefined);
  let loadedScopeKey = $state<string | undefined>(undefined);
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
    const width = panelEl?.clientWidth ?? window.innerWidth;
    if (!width) return;
    isNarrow = width < 700;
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

  let htmlPreview = $derived.by(() => {
    // Re-snapshot theme tokens whenever the active light/dark preset or accent changes.
    void theme.renderKey;
    return buildHtmlNotePreview(contentInput, currentNote?.format);
  });

  // ── Load on mount ─────────────────────────────────────────────────────────
  onMount(() => {
    notesStore.isPanelOpen = true;
    window.addEventListener('keydown', handleGlobalKeydown);
    window.addEventListener('open-notes-graph', handleOpenGraphEvent);
    window.addEventListener('kory-notes-review-draft', handleReviewDraftEvent);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    updateNarrow();
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateNarrow) : null;
    resize?.observe(panelEl);
    window.addEventListener('resize', updateNarrow);
    // After the first flush: the initial project transition resets the editor,
    // and a link that was waiting for this panel must open after that.
    void tick().then(() => {
      if (panelDestroyed) return;
      stopReceivingNoteTargets = receiveNoteTargets((target) => void handleOpenNoteTarget(target));
    });
    return () => resize?.disconnect();
  });
  let stopReceivingNoteTargets: (() => void) | undefined;
  let panelDestroyed = false;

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

  /** Resolve chat links, then use the same draft protection as sidebar navigation.
   * A link into another project switches scope to that project first, so the
   * note opens instead of being silently dropped by the scoped catalog. */
  async function handleOpenNoteTarget(target: NoteLinkTarget): Promise<void> {
    let id = await notesStore.resolveNoteTarget(target);
    let ownerProject = id ? notesStore.projectRootForNoteId(id) : undefined;
    if (!ownerProject) {
      const found = await notesStore.findNoteInAnyProject(target).catch(() => null);
      if (found) {
        id = found.id;
        ownerProject = found.projectRoot;
      }
    }
    if (!id) {
      toastStore.error('The linked note was not found in any project.');
      return;
    }
    if (ownerProject && projectStore.scope === 'project' && ownerProject !== projectStore.currentPath) {
      try {
        const res = await selectProjectNavigation(ownerProject);
        if (!res.ok) {
          toastStore.error(res.error);
          return;
        }
      } catch (error) {
        toastStore.error(error instanceof Error ? error.message : 'Could not switch project');
        return;
      }
      // Let the project transition effect reload the catalog for the new
      // project before the note fetch is issued under its header.
      await tick();
      await tick();
    }
    await openNote(id);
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
    stopReceivingNoteTargets?.();
    panelDestroyed = true;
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
    const scopeKey = projectStore.scope;
    if (projectPath === loadedProjectPath && scopeKey === loadedScopeKey) return;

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
    loadedScopeKey = scopeKey;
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

    if (projectPath || scopeKey === 'all') {
      // The store owns the single refresh path. Before mount this is a no-op;
      // setting isPanelOpen=true then starts it. Project changes while mounted
      // come through here and reuse the same catalog/folder/graph sequence.
      // A scope-only change (same project, all-projects now selected) reloads
      // the merged catalog through the same transition.
      void notesStore.refreshOpenPanel();
      if (projectPath) void refreshDurableDrafts(projectPath);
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
    if (!active || (embedded && !panelEl.contains(e.target as Node))) return;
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
      if (isNarrow) showSidebar = false;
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

<div bind:this={panelEl} class="notes-workspace relative flex h-full min-h-0 min-w-0" style="background: var(--color-surface-1);">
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
  {#if isNarrow && showSidebar && !(embedded && !currentNote)}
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
    fillWidth={embedded && !currentNote}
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
    <NotesTabBar
      {isNarrow}
      bind:showSidebar
      bind:activeView
      {currentNote}
      {reviewCount}
      {tags}
      bind:pinned
      bind:includeInContext
      {isDirty}
      {saveState}
      {overNoteBudget}
      {availableTags}
      onIconMenuAt={(x, y) => (editorIconMenu = { x, y })}
      onIconContextMenu={openEditorIconMenu}
      onAskAgent={askAgent}
      onToggleFormat={() => void toggleNoteFormat()}
      onOpenRecovery={openRecovery}
      onAddTag={addTag}
      onEdit={scheduleAutosave}
      onSave={() => void saveCurrentNote()}
      onDelete={(event) => void deleteCurrentNote(event)}
      onCreateTemplate={(value) => void createTemplate(value)}
      onSwitchGraph={() => void switchToGraph()}
      onSwitchCanvas={switchToCanvas}
    />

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
