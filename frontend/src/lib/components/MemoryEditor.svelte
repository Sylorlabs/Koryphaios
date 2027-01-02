<script lang="ts">
  import { marked } from 'marked';
  import DOMPurify from 'dompurify';
  import { onMount, tick } from 'svelte';
  import AlertTriangle from 'lucide-svelte/icons/alert-triangle';
  import Brain from 'lucide-svelte/icons/brain';
  import BookOpen from 'lucide-svelte/icons/book-open';
  import Check from 'lucide-svelte/icons/check';
  import FilePlus2 from 'lucide-svelte/icons/file-plus-2';
  import FileText from 'lucide-svelte/icons/file-text';
  import FolderOpen from 'lucide-svelte/icons/folder-open';
  import LoaderCircle from 'lucide-svelte/icons/loader-circle';
  import MessageSquare from 'lucide-svelte/icons/message-square';
  import Pencil from 'lucide-svelte/icons/pencil';
  import Plus from 'lucide-svelte/icons/plus';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import RotateCcw from 'lucide-svelte/icons/rotate-ccw';
  import Save from 'lucide-svelte/icons/save';
  import Search from 'lucide-svelte/icons/search';
  import SlidersHorizontal from 'lucide-svelte/icons/sliders-horizontal';
  import Sparkles from 'lucide-svelte/icons/sparkles';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import User from 'lucide-svelte/icons/user';
  import X from 'lucide-svelte/icons/x';
  import ArrowLeft from 'lucide-svelte/icons/arrow-left';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import KnowledgeScope from './KnowledgeScope.svelte';
  import DocumentEditor from './DocumentEditor.svelte';
  import '$lib/styles/document.css';
  import {
    memoryStore,
    type BuiltInMemorySource,
    type MemoryFile,
    type MemorySourceKey,
    type ProjectMemoryDocument,
  } from '$lib/stores/memory.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { projectDisplayName, projectStore } from '$lib/stores/project.svelte';
  import { selectProjectNavigation } from '$lib/utils/project-navigation';
  import { toastStore } from '$lib/stores/toast.svelte';
  import SettingsSwitch from '$lib/components/SettingsSwitch.svelte';
  import NumberStepper from '$lib/components/NumberStepper.svelte';
  import KorySelect from '$lib/components/KorySelect.svelte';
  import { apiFetch } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import {
    autosaveDelayForDraft,
    createDraftRegistry,
    draftExitAction,
    isCurrentDraftVersion,
    utf8DraftBytes,
  } from '$lib/utils/draft-save';
  import { loadAgentEditorDraft } from '$lib/utils/unsaved-editor-drafts';
  import { formatShortcut } from '$lib/utils/platform';

  type BuiltInId = BuiltInMemorySource;
  type CustomDocument = ProjectMemoryDocument & { scope: 'project' | 'universal' };
  type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error' | 'conflict';
  interface StrandedMemoryDraft {
    projectPath: string;
    sessionId: string | null;
    builtIn: BuiltInId;
    custom: CustomDocument | null;
    title: string;
    content: string;
    revision: string | null;
  }

  const builtInDocuments: Array<{
    id: BuiltInId;
    scopeGroup: 'project' | 'workspace' | 'session' | 'universal';
    title: string;
    description: string;
    icon: typeof Brain;
  }> = [
    {
      id: 'project',
      scopeGroup: 'project',
      title: 'Project memory',
      description: 'Durable facts and decisions',
      icon: FolderOpen,
    },
    {
      id: 'rules',
      scopeGroup: 'project',
      title: 'Project rules',
      description: 'Conventions for this repo',
      icon: BookOpen,
    },
    {
      id: 'session',
      scopeGroup: 'session',
      title: 'Session memory',
      description: 'Continuity for this chat',
      icon: MessageSquare,
    },
    {
      id: 'project-preferences',
      scopeGroup: 'project',
      title: 'Project workflow preferences',
      description: 'Standing guidance for this project',
      icon: User,
    },
    {
      id: 'workspace',
      scopeGroup: 'workspace',
      title: 'Workspace memory',
      description: 'Shared facts for projects in this workspace',
      icon: FolderOpen,
    },
    {
      id: 'workspace-preferences',
      scopeGroup: 'workspace',
      title: 'Workspace workflow preferences',
      description: 'Inherited standing guidance',
      icon: User,
    },
    {
      id: 'universal',
      scopeGroup: 'universal',
      title: 'Universal memory',
      description: 'Facts about you, learned across projects',
      icon: Brain,
    },
    {
      id: 'universal-preferences',
      scopeGroup: 'universal',
      title: 'Universal preferences',
      description: 'How you like things presented and done',
      icon: User,
    },
    {
      id: 'universal-rules',
      scopeGroup: 'universal',
      title: 'Universal rules',
      description: 'Standing instructions for all chats',
      icon: BookOpen,
    },
  ];
  const projectBuiltIns = builtInDocuments.filter((doc) => doc.scopeGroup === 'project');
  const workspaceBuiltIns = builtInDocuments.filter((doc) => doc.scopeGroup === 'workspace');
  const sessionBuiltIns = builtInDocuments.filter((doc) => doc.scopeGroup === 'session');
  const universalBuiltIns = builtInDocuments.filter((doc) => doc.scopeGroup === 'universal');
  const autosaveOptions = [
    { value: '500', label: '0.5 seconds' },
    { value: '1500', label: '1.5 seconds' },
    { value: '3000', label: '3 seconds' },
    { value: '5000', label: '5 seconds' },
    { value: '10000', label: '10 seconds' },
  ];

  // Custom documents group collapsibly by kind (memory files vs rule files)
  // so a project with many rule files stays scannable.
  let collapsedGroups = $state<Record<string, boolean>>({});
  function toggleGroup(key: string) {
    collapsedGroups[key] = !collapsedGroups[key];
  }

  let selectedBuiltIn = $state<BuiltInId>('project');
  let selectedCustom = $state<CustomDocument | null>(null);
  let customFile = $state<MemoryFile | null>(null);
  let content = $state('');
  let savedContent = $state('');
  let editMode = $state(false);
  let editorMode = $state<'visual' | 'source' | 'split'>('visual');
  let showDocumentOnNarrow = $state(false);
  let loadingDocument = $state(false);
  let query = $state('');
  let showPolicy = $state(false);
  let showNewDocument = $state(false);
  let newDocumentName = $state('');
  let newDocumentKind = $state<'memory' | 'rules'>('memory');
  let newDocumentScope = $state<'project' | 'universal'>('project');
  let saveState = $state<SaveState>('idle');
  let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  let savePromise: Promise<boolean> | null = null;
  let editVersion = 0;
  let draftRevision = $state<string | null>(null);
  let loadedProjectPath = $state<string | null | undefined>(undefined);
  let loadedSessionId = $state<string | null | undefined>(undefined);
  let editingSessionId = $state<string | null>(sessionStore.activeSessionId ?? null);
  const draftRegistry = createDraftRegistry<StrandedMemoryDraft>('memory-editor');
  let strandedDrafts = $state<StrandedMemoryDraft[]>(draftRegistry.list());
  let strandedDraft = $derived(strandedDrafts[0] ?? null);
  let projectLoadPromise: Promise<void> | null = null;
  let policyTriggerEl = $state<HTMLButtonElement | undefined>(undefined);
  let policyCloseEl = $state<HTMLButtonElement | undefined>(undefined);
  let newDocumentTriggerEl = $state<HTMLButtonElement | undefined>(undefined);
  let newDocumentNameEl = $state<HTMLInputElement | undefined>(undefined);
  let documentSelectionGeneration = 0;

  let isDirty = $derived(content !== savedContent);
  let contentBytes = $derived(utf8DraftBytes(content));
  let byteLimit = $derived(
    memoryStore.settings?.documentSizeLimitEnabled
      ? (memoryStore.settings.maxDocumentBytes ?? 1_000_000)
      : 5_000_000,
  );
  let overBudget = $derived(contentBytes > byteLimit);
  let renderedContent = $derived(
    DOMPurify.sanitize(
      marked.parse(content || '*Nothing has been written here yet.*', { async: false }) as string,
    ),
  );
  let customProjectDocuments = $derived<CustomDocument[]>(
    memoryStore.documents
      .filter(
        (document) =>
          !(document.kind === 'memory' && document.name === 'project.md') &&
          !(document.kind === 'rules' && document.name === 'rules.md'),
      )
      .map((document) => ({ ...document, scope: 'project' as const })),
  );
  let customUniversalDocuments = $derived<CustomDocument[]>(
    memoryStore.universalDocuments
      .filter(
        (document) =>
          !(document.kind === 'memory' && document.name === 'universal-memory.md') &&
          !(document.kind === 'rules' && document.name === 'universal-rules.md'),
      )
      .map((document) => ({ ...document, scope: 'universal' as const })),
  );

  function isUniversalBuiltIn(id: BuiltInId): boolean {
    return id === 'universal' || id === 'universal-rules' || id === 'universal-preferences';
  }

  let activeSource = $derived<MemorySourceKey>(
    selectedCustom
      ? selectedCustom.scope === 'universal'
        ? `universal-document:${selectedCustom.kind}:${selectedCustom.name}`
        : `document:${selectedCustom.kind}:${selectedCustom.name}`
      : selectedBuiltIn,
  );
  let activeError = $derived(memoryStore.errorFor(activeSource));
  let documentsError = $derived(
    memoryStore.errorFor('documents') ?? memoryStore.errorFor('universal-documents'),
  );
  let settingsError = $derived(memoryStore.errorFor('settings'));
  const isRules = $derived(
    selectedCustom?.kind === 'rules' ||
      (!selectedCustom && (selectedBuiltIn === 'rules' || selectedBuiltIn === 'universal-rules')),
  );
  const isPreferences = $derived(!selectedCustom && ['universal-preferences','project-preferences','workspace-preferences'].includes(selectedBuiltIn));
  let inheritedPreview = $state<{ name: string; content: string } | null>(null);
  let inheritedPreviewError = $state('');
  let inheritedPreviewEpoch = 0;
  $effect(() => { projectStore.currentPath; inheritedPreviewEpoch++; inheritedPreview = null; inheritedPreviewError = ''; });
  async function openInheritedWorkspaceDocument(name: string) {
    const epoch = ++inheritedPreviewEpoch;
    inheritedPreview = null; inheritedPreviewError = '';
    try {
      const file = await memoryStore.loadInheritedWorkspaceDocument(name);
      if (epoch === inheritedPreviewEpoch && file) inheritedPreview = { name, content: file.content };
    } catch (err) { if (epoch === inheritedPreviewEpoch) inheritedPreviewError = err instanceof Error ? err.message : 'Could not open inherited document'; }
  }
  const isWorkspaceSelection = $derived(!selectedCustom && (selectedBuiltIn === 'workspace' || selectedBuiltIn === 'workspace-preferences'));
  let recoveredWorkflowDraft = $state('');
  $effect(() => { recoveredWorkflowDraft = loadAgentEditorDraft(projectStore.currentPath ?? 'personal').preferences ?? ''; });
  const isUniversalSelection = $derived(
    selectedCustom ? selectedCustom.scope === 'universal' : isUniversalBuiltIn(selectedBuiltIn),
  );
  const projectScope = $derived(
    memoryStore.storageScope
      ? `${memoryStore.storageScope.kind === 'workspace' ? 'Workspace' : 'Project'} · ${memoryStore.storageScope.name}`
      : memoryStore.isLoading
        ? 'Resolving memory scope…'
        : `Project / workspace · ${projectDisplayName(projectStore.currentPath) || 'Choose a project'}`,
  );
  const currentScope = $derived(
    isUniversalSelection
      ? 'Personal'
      : !selectedCustom && selectedBuiltIn === 'session'
        ? 'Session'
        : isWorkspaceSelection ? 'Workspace' : 'Project',
  );

  function sourceTitle(id: BuiltInId): string {
    return getBuiltInDefinition(id).title;
  }

  function scopeExplanation(): string {
    if (!selectedCustom && selectedBuiltIn === 'universal-rules') {
      return 'Universal rules apply across every project and conversation on this computer. Agents can add or refine rules here whenever your standing workflow changes.';
    }
    if (!selectedCustom && selectedBuiltIn === 'universal-preferences') {
      return 'Universal preferences apply to all projects. Existing workflow preferences remain separate under Project and Workspace workflow preferences; nothing is copied globally.';
    }
    if (isUniversalSelection) {
      return 'Universal memory stores your personal facts and topic docs across all projects on this computer. It stays separate from each project’s Notes collection and personal Skills.';
    }
    if (!selectedCustom && selectedBuiltIn === 'session') {
      return 'Session memory belongs to the current conversation. It preserves continuity and compacted summaries, rather than becoming a document in the project’s Notes collection.';
    }
    if (isWorkspaceSelection) return memoryStore.workspaceScope
      ? `Shared by projects in ${memoryStore.workspaceScope.name}. Existing workspace memory and workflow preferences remain here, never in Universal.`
      : 'This project does not belong to a registered workspace.';
    if (!selectedCustom && selectedBuiltIn === 'project-preferences') return 'Project workflow preferences guide the manager and Critic for this project only; inherited workspace preferences are separately editable.';
    return 'Project memory and rules belong to the selected project. Workspace documents are a separate inherited tier.';
  }

  function getBuiltInFile(id: BuiltInId): MemoryFile | null {
    if (id === 'universal') return memoryStore.universal;
    if (id === 'universal-rules') return memoryStore.universalRules;
    if (id === 'universal-preferences') return memoryStore.universalPreferences;
    if (id === 'project') return memoryStore.project;
    if (id === 'workspace' || id === 'project-preferences' || id === 'workspace-preferences') return memoryStore.scopedFile(id);
    if (id === 'session') return memoryStore.session;
    return memoryStore.rules;
  }

  function getBuiltInDefinition(id: BuiltInId) {
    return builtInDocuments.find((document) => document.id === id)!;
  }

  function currentFile(): MemoryFile | null {
    return selectedCustom ? customFile : getBuiltInFile(selectedBuiltIn);
  }

  function currentTitle(): string {
    return selectedCustom?.name.replace(/\.md$/i, '') ?? sourceTitle(selectedBuiltIn);
  }

  function currentDescription(): string {
    if (selectedCustom) {
      const scopeLabel = selectedCustom.scope === 'universal' ? 'Universal' : 'Project';
      return selectedCustom.kind === 'memory'
        ? `${scopeLabel} memory document`
        : `${scopeLabel} rules document`;
    }
    return getBuiltInDefinition(selectedBuiltIn).description;
  }

  function currentBadgeLabel(): string {
    if (isPreferences) return 'Preferences';
    if (isRules) return 'Rules';
    return 'Context';
  }

  function emptyStateCopy(): { heading: string; body: string } {
    if (!selectedCustom && (selectedBuiltIn === 'workspace' || selectedBuiltIn === 'project-preferences' || selectedBuiltIn === 'workspace-preferences')) return { heading: 'No document yet', body: 'Initialize an empty structure for this scope, then add only the facts or preferences you want.' };
    if (selectedBuiltIn === 'universal-preferences') {
      return {
        heading: 'Set your working preferences',
        body: 'Capture how you prefer responses, formatting, and collaboration across all projects.',
      };
    }
    if (selectedBuiltIn === 'universal-rules') {
      return {
        heading: 'Set your universal rules',
        body: 'Write standing instructions that apply to every project and conversation.',
      };
    }
    if (selectedBuiltIn === 'universal') {
      return {
        heading: 'Remember personal context',
        body: 'Keep durable facts, environment notes, and conventions you want available everywhere.',
      };
    }
    if (isRules) {
      return {
        heading: 'Set your conventions',
        body: 'Write standing instructions for this project. Use Skills for procedures that apply to specific tasks.',
      };
    }
    return {
      heading: 'Start with what matters',
      body: 'Capture a few durable facts or decisions. Save long reports and research in Notes.',
    };
  }

  function isSelectedBuiltIn(id: BuiltInId) {
    return !selectedCustom && selectedBuiltIn === id;
  }

  function isSelectedCustom(doc: CustomDocument) {
    return (
      selectedCustom?.name === doc.name &&
      selectedCustom?.kind === doc.kind &&
      selectedCustom?.scope === doc.scope
    );
  }

  function matches(document: {
    name?: string;
    title?: string;
    description?: string;
    scope?: string;
    kind?: string;
  }) {
    const term = query.trim().toLowerCase();
    if (!term) return true;
    return [document.name, document.title, document.description, document.scope, document.kind]
      .filter(Boolean)
      .some((value) => value!.toLowerCase().includes(term));
  }

  function cancelAutosave() {
    if (autosaveTimer) clearTimeout(autosaveTimer);
    autosaveTimer = null;
  }

  function memoryDraftKey(
    draft: Pick<StrandedMemoryDraft, 'projectPath' | 'sessionId' | 'builtIn' | 'custom'>,
  ): string {
    const documentId = draft.custom
      ? `${draft.custom.scope}:${draft.custom.kind}:${draft.custom.name}`
      : draft.builtIn === 'session'
        ? `session:${draft.sessionId ?? 'none'}`
        : draft.builtIn;
    return `${draft.projectPath}\0${documentId}`;
  }

  function refreshDrafts(): void {
    strandedDrafts = draftRegistry.list();
  }

  function holdCurrentDraft(projectPath = loadedProjectPath): void {
    if (!isDirty || !projectPath) return;
    const draft: StrandedMemoryDraft = {
      projectPath,
      sessionId: editingSessionId,
      builtIn: selectedBuiltIn,
      custom: selectedCustom,
      title: currentTitle(),
      content,
      revision: draftRevision,
    };
    draftRegistry.set(memoryDraftKey(draft), draft);
    refreshDrafts();
  }

  function restoreHeldDraft(
    projectPath: string,
    builtIn: BuiltInId,
    custom: CustomDocument | null,
  ): void {
    const probe: StrandedMemoryDraft = {
      projectPath,
      sessionId: editingSessionId,
      builtIn,
      custom,
      title: '',
      content: '',
      revision: null,
    };
    const key = memoryDraftKey(probe);
    const draft = draftRegistry.get(key);
    if (!draft) return;
    content = draft.content;
    draftRevision = draft.revision;
    editVersion++;
    editMode = true;
    saveState = content === savedContent ? 'saved' : 'dirty';
    draftRegistry.delete(key);
    refreshDrafts();
  }

  function scheduleAutosave() {
    editVersion++;
    saveState = 'dirty';
    cancelAutosave();
    const delay = autosaveDelayForDraft({
      enabled: memoryStore.settings?.autosaveEnabled ?? true,
      overBudget,
      delayMs: memoryStore.settings?.autosaveDelayMs ?? 1500,
    });
    if (delay === null) return;
    autosaveTimer = setTimeout(() => void saveCurrentDocument(false), delay);
  }

  async function performSave(draft: string, expectedRevision?: string | null): Promise<boolean> {
    if (selectedCustom) {
      const file =
        selectedCustom.scope === 'universal'
          ? await memoryStore.saveUniversalDocument(
              selectedCustom.name,
              selectedCustom.kind,
              draft,
              expectedRevision,
            )
          : await memoryStore.saveDocument(
              selectedCustom.name,
              selectedCustom.kind,
              draft,
              expectedRevision,
            );
      if (!file) return false;
      customFile = file;
      return true;
    }
    if (selectedBuiltIn === 'universal') {
      return memoryStore.saveUniversalMemory(draft, expectedRevision);
    }
    if (selectedBuiltIn === 'universal-rules') {
      return memoryStore.saveUniversalRules(draft, expectedRevision);
    }
    if (selectedBuiltIn === 'universal-preferences') {
      return memoryStore.saveUniversalPreferences(draft, expectedRevision);
    }
    if (selectedBuiltIn === 'project') {
      return memoryStore.saveProjectMemory(draft, expectedRevision);
    }
    if (selectedBuiltIn === 'workspace' || selectedBuiltIn === 'project-preferences' || selectedBuiltIn === 'workspace-preferences') return memoryStore.saveScopedMemory(selectedBuiltIn, draft, expectedRevision);
    if (selectedBuiltIn === 'rules') {
      return memoryStore.saveRules(draft, expectedRevision);
    }
    if (editingSessionId) {
      return memoryStore.saveSessionMemory(editingSessionId, draft, expectedRevision);
    }
    return false;
  }

  async function saveCurrentDocument(
    exitEditMode = false,
    expectedRevision = draftRevision,
  ): Promise<boolean> {
    cancelAutosave();
    if (!isDirty && !memoryStore.conflict) {
      if (exitEditMode) editMode = false;
      return true;
    }
    if (overBudget) {
      saveState = 'error';
      return false;
    }
    if (savePromise) {
      const pending = savePromise;
      const success = await pending;
      if (!success) return false;
      return isDirty && !memoryStore.conflict ? saveCurrentDocument(exitEditMode) : true;
    }

    const draft = content;
    const version = editVersion;
    saveState = 'saving';
    savePromise = performSave(draft, expectedRevision)
      .then((success) => {
        if (!success) {
          saveState = memoryStore.conflict ? 'conflict' : 'error';
          return false;
        }
        draftRevision = currentFile()?.revision ?? expectedRevision ?? null;
        if (isCurrentDraftVersion(version, editVersion)) {
          savedContent = draft;
          saveState = 'saved';
          if (loadedProjectPath) {
            draftRegistry.delete(
              memoryDraftKey({
                projectPath: loadedProjectPath,
                sessionId: editingSessionId,
                builtIn: selectedBuiltIn,
                custom: selectedCustom,
              }),
            );
            refreshDrafts();
          }
          if (exitEditMode) editMode = false;
        } else {
          saveState = 'dirty';
        }
        return true;
      })
      .finally(() => {
        savePromise = null;
      });
    return savePromise;
  }

  async function canLeaveCurrentDocument(): Promise<boolean> {
    cancelAutosave();
    const action = draftExitAction({
      dirty: isDirty,
      autosaveEnabled: memoryStore.settings?.autosaveEnabled ?? true,
    });
    if (action === 'none') return true;
    if (action === 'hold') {
      holdCurrentDraft();
      return true;
    }
    return saveCurrentDocument(false);
  }

  async function applyBuiltInDocument(id: BuiltInId) {
    if (isSelectedBuiltIn(id) || !(await canLeaveCurrentDocument())) return;
    const generation = ++documentSelectionGeneration;
    selectedBuiltIn = id;
    selectedCustom = null;
    customFile = null;
    if (id === 'session') editingSessionId = sessionStore.activeSessionId ?? null;
    loadingDocument = true;
    await memoryStore.loadBuiltIn(id, editingSessionId);
    if (generation !== documentSelectionGeneration) return;
    loadingDocument = false;
    const file = getBuiltInFile(id);
    content = file?.content ?? '';
    savedContent = file?.content ?? '';
    draftRevision = file?.revision ?? null;
    editMode = false;
    saveState = 'idle';
    memoryStore.clearConflict();
    memoryStore.setActiveTab(id);
    if (loadedProjectPath) restoreHeldDraft(loadedProjectPath, id, null);
  }

  async function selectCustomDocument(document: CustomDocument) {
    if (isSelectedCustom(document)) return;
    if (!(await canLeaveCurrentDocument())) return;
    const generation = ++documentSelectionGeneration;
    selectedCustom = document;
    customFile = null;
    content = '';
    savedContent = '';
    draftRevision = null;
    editMode = false;
    saveState = 'idle';
    memoryStore.clearConflict();
    loadingDocument = true;
    const file =
      document.scope === 'universal'
        ? await memoryStore.loadUniversalDocument(document.name, document.kind)
        : await memoryStore.loadDocument(document.name, document.kind);
    if (generation !== documentSelectionGeneration) return;
    loadingDocument = false;
    if (!file) return;
    customFile = file;
    content = file.content;
    savedContent = file.content;
    draftRevision = file.revision;
    editMode = false;
    saveState = 'idle';
    if (loadedProjectPath) restoreHeldDraft(loadedProjectPath, selectedBuiltIn, document);
  }

  async function initializeCurrentDocument() {
    if (selectedCustom) return;
    if (selectedBuiltIn === 'universal') await memoryStore.initializeUniversalMemory();
    if (selectedBuiltIn === 'universal-rules') await memoryStore.initializeUniversalRules();
    if (selectedBuiltIn === 'universal-preferences') {
      await memoryStore.initializeUniversalPreferences();
    }
    if (selectedBuiltIn === 'project') await memoryStore.initializeProjectMemory();
    if (selectedBuiltIn === 'workspace' || selectedBuiltIn === 'project-preferences' || selectedBuiltIn === 'workspace-preferences') await memoryStore.initializeScopedMemory(selectedBuiltIn);
    if (selectedBuiltIn === 'rules') await memoryStore.initializeRules();
    if (selectedBuiltIn === 'session' && editingSessionId) {
      await memoryStore.initializeSessionMemory(editingSessionId);
    }
    const file = getBuiltInFile(selectedBuiltIn);
    content = file?.content ?? '';
    savedContent = file?.content ?? '';
    draftRevision = file?.revision ?? null;
  }

  function discardChanges() {
    cancelAutosave();
    content = savedContent;
    editVersion++;
    editMode = false;
    saveState = 'idle';
    memoryStore.clearConflict();
    memoryStore.clearError(activeSource);
  }

  async function createDocument() {
    if (!newDocumentName.trim() || !(await canLeaveCurrentDocument())) return;
    const scope = newDocumentScope;
    const created =
      scope === 'universal'
        ? await memoryStore.createUniversalDocument(newDocumentName, newDocumentKind)
        : await memoryStore.createDocument(newDocumentName, newDocumentKind);
    if (created) {
      newDocumentName = '';
      showNewDocument = false;
      await selectCustomDocument({ ...created, scope });
    }
  }

  async function deleteCurrentCustomDocument() {
    if (!selectedCustom) return;
    const target = selectedCustom;
    if (!confirm(`Delete "${target.name.replace(/\.md$/i, '')}"?`)) return;
    const ok =
      target.scope === 'universal'
        ? await memoryStore.deleteUniversalDocument(target.name, target.kind)
        : await memoryStore.deleteDocument(target.name, target.kind);
    if (!ok) return;
    selectedCustom = null;
    customFile = null;
    editMode = false;
    saveState = 'idle';
    const fallback: BuiltInId =
      target.scope === 'universal'
        ? target.kind === 'rules'
          ? 'universal-rules'
          : 'universal'
        : target.kind === 'rules'
          ? 'rules'
          : 'project';
    await applyBuiltInDocument(fallback);
  }

  interface ExternalMemoryProviderInfo {
    provider: string;
    supported: boolean;
    connected: boolean;
    selected: boolean;
    scope: string;
    scopeRequired: boolean;
  }

  // External memory providers are reported by the backend, which knows which
  // adapters implement memory and which credential is actually connected. The
  // client never guesses a provider list.
  let externalMemoryProviders = $state<ExternalMemoryProviderInfo[]>([]);

  interface SemanticStatus {
    mode: '' | 'off' | 'local' | 'custom';
    local: {
      available: boolean;
      endpoint: string;
      model: string | null;
      dimensions: number;
      reason?: 'no-server' | 'no-model';
    };
    custom: { endpoint: string; model: string; hasKey: boolean };
  }
  let semanticStatus = $state<SemanticStatus | null>(null);

  async function loadSemanticStatus() {
    try {
      const response = await apiFetch(apiUrl('/api/memory/semantic-status'));
      const result = await response.json();
      semanticStatus = response.ok && result.data ? result.data : null;
    } catch {
      semanticStatus = null;
    }
  }

  let selectedExternalNeedsScope = $derived(
    externalMemoryProviders.some(
      (provider) =>
        provider.provider === memoryStore.settings?.externalMemoryProvider &&
        provider.scopeRequired,
    ),
  );

  async function loadExternalMemoryProviders() {
    try {
      const response = await apiFetch(apiUrl('/api/memory/external/providers'));
      const result = await response.json();
      externalMemoryProviders = response.ok && Array.isArray(result.data) ? result.data : [];
    } catch {
      externalMemoryProviders = [];
    }
  }

  function toggleSetting(
    key:
      | 'universalMemoryEnabled'
      | 'projectMemoryEnabled'
      | 'workspaceMemoryEnabled'
      | 'sessionMemoryEnabled'
      | 'rulesEnabled'
      | 'autoIncludeInContext'
      | 'agentMemoryEnabled'
      | 'learnFromChats'
      | 'maxContextTokensEnabled'
      | 'autosaveEnabled'
      | 'documentSizeLimitEnabled'
      | 'externalMemoryEnabled'
      | 'externalMemoryInContext',
  ) {
    if (!memoryStore.settings) return;
    void memoryStore.saveSettings({ [key]: !memoryStore.settings[key] });
  }

  async function retryCurrentLoad() {
    const generation = ++documentSelectionGeneration;
    const custom = selectedCustom ? { ...selectedCustom } : null;
    const builtIn = selectedBuiltIn;
    const sessionId = editingSessionId;
    const source: MemorySourceKey = custom
      ? custom.scope === 'universal'
        ? `universal-document:${custom.kind}:${custom.name}`
        : `document:${custom.kind}:${custom.name}`
      : builtIn;
    memoryStore.clearError(source);
    loadingDocument = true;
    try {
      if (custom) {
        const file =
          custom.scope === 'universal'
            ? await memoryStore.loadUniversalDocument(custom.name, custom.kind)
            : await memoryStore.loadDocument(custom.name, custom.kind);
        if (generation !== documentSelectionGeneration) return;
        if (file) {
          customFile = file;
          if (!isDirty) {
            content = savedContent = file.content;
            draftRevision = file.revision;
          }
        }
      } else if (builtIn === 'universal') await memoryStore.loadUniversalMemory();
      else if (builtIn === 'universal-rules') await memoryStore.loadUniversalRules();
      else if (builtIn === 'universal-preferences') await memoryStore.loadUniversalPreferences();
      else if (builtIn === 'project') await memoryStore.loadProjectMemory();
      else if (builtIn === 'workspace' || builtIn === 'project-preferences' || builtIn === 'workspace-preferences') await memoryStore.loadScopedMemory(builtIn);
      else if (builtIn === 'rules') await memoryStore.loadRules();
      else if (sessionId) {
        await memoryStore.loadSessionMemory(sessionId);
      }
    } finally {
      if (generation === documentSelectionGeneration) loadingDocument = false;
    }
  }

  async function retryActiveOperation() {
    if (saveState === 'error' && isDirty) {
      await saveCurrentDocument(false);
      return;
    }
    await retryCurrentLoad();
  }

  function loadRemoteVersion() {
    const remote = memoryStore.conflict?.remote;
    if (!remote) return;
    if (selectedCustom) customFile = remote;
    content = remote.content;
    savedContent = remote.content;
    draftRevision = remote.revision;
    editVersion++;
    saveState = 'idle';
    memoryStore.clearConflict();
    memoryStore.clearError(activeSource);
  }

  function keepLocalVersion() {
    const remoteRevision = memoryStore.conflict?.remote.revision;
    if (remoteRevision === undefined) return;
    memoryStore.clearConflict();
    memoryStore.clearError(activeSource);
    void saveCurrentDocument(false, remoteRevision);
  }

  async function recoverStrandedDraft() {
    const draft = strandedDraft;
    if (!draft) return;
    const selection = await selectProjectNavigation(draft.projectPath);
    if (!selection.ok) {
      toastStore.error(selection.error);
      return;
    }
    await tick();
    await projectLoadPromise;
    if (projectStore.currentPath !== draft.projectPath) return;

    selectedBuiltIn = draft.builtIn;
    selectedCustom = draft.custom;
    editingSessionId = draft.sessionId;
    if (draft.custom) {
      const remote =
        draft.custom.scope === 'universal'
          ? await memoryStore.loadUniversalDocument(draft.custom.name, draft.custom.kind)
          : await memoryStore.loadDocument(draft.custom.name, draft.custom.kind);
      if (!remote) {
        toastStore.error('The original document could not be reopened. The draft is still held.');
        return;
      }
      customFile = remote;
      savedContent = remote.content;
    } else {
      await memoryStore.loadBuiltIn(draft.builtIn, draft.sessionId);
      customFile = null;
      savedContent = getBuiltInFile(draft.builtIn)?.content ?? '';
    }
    content = draft.content;
    draftRevision = draft.revision;
    editVersion++;
    editMode = true;
    saveState = content === savedContent ? 'saved' : 'dirty';
    draftRegistry.delete(memoryDraftKey(draft));
    refreshDrafts();
    toastStore.info(`Recovered the unsaved draft for ${draft.title}`);
  }

  function discardStrandedDraft() {
    if (!strandedDraft) return;
    if (!confirm(`Discard the unsaved draft for "${strandedDraft.title}"?`)) return;
    draftRegistry.delete(memoryDraftKey(strandedDraft));
    refreshDrafts();
    toastStore.info('Discarded the held memory draft');
  }

  function formatDate(value: number | null | undefined) {
    if (!value) return 'Not saved yet';
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(value);
  }

  function formatBytes(value: number) {
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
    return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
  }

  function handleWindowKeydown(event: KeyboardEvent) {
    if (editMode && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void saveCurrentDocument(false);
      return;
    }
    if (event.key !== 'Escape') return;
    if (showNewDocument) {
      event.preventDefault();
      showNewDocument = false;
      void tick().then(() => newDocumentTriggerEl?.focus());
      return;
    }
    if (!showPolicy) return;
    event.preventDefault();
    showPolicy = false;
    void tick().then(() => policyTriggerEl?.focus());
  }

  $effect(() => {
    const projectPath = projectStore.currentPath;
    const sessionId = sessionStore.activeSessionId ?? null;
    const projectChanged = projectPath !== loadedProjectPath;
    const sessionChanged = sessionId !== loadedSessionId;
    if (!projectChanged && !sessionChanged) return;

    const previousProjectPath = loadedProjectPath;
    const projectScopedSelection = selectedCustom
      ? selectedCustom.scope !== 'universal'
      : !isUniversalBuiltIn(selectedBuiltIn);
    const affectedSelection =
      (projectChanged && projectScopedSelection) ||
      (sessionChanged && !selectedCustom && selectedBuiltIn === 'session');
    if (
      previousProjectPath !== undefined &&
      previousProjectPath !== null &&
      affectedSelection &&
      isDirty
    ) {
      holdCurrentDraft(previousProjectPath);
    }

    loadedProjectPath = projectPath;
    loadedSessionId = sessionId;
    cancelAutosave();
    documentSelectionGeneration++;

    if (projectChanged) {
      memoryStore.beginProjectTransition();
      if (projectScopedSelection) {
        selectedBuiltIn = 'project';
        selectedCustom = null;
        customFile = null;
        editingSessionId = sessionId;
        content = '';
        savedContent = '';
        draftRevision = null;
        editMode = false;
        saveState = 'idle';
      }

      loadingDocument = true;
      const expectedProject = projectPath;
      const load = memoryStore.loadAllMemory(sessionId ?? undefined).then(() => {
        if (projectStore.currentPath !== expectedProject) return;
        loadingDocument = false;
        if (projectScopedSelection) {
          const file = memoryStore.project;
          content = file?.content ?? '';
          savedContent = file?.content ?? '';
          draftRevision = file?.revision ?? null;
          if (expectedProject) restoreHeldDraft(expectedProject, 'project', null);
        } else if (isDirty) {
          scheduleAutosave();
        }
      });
      projectLoadPromise = load;
      return;
    }

    if (sessionChanged) {
      if (!selectedCustom && selectedBuiltIn === 'session' && isDirty && loadedProjectPath) {
        holdCurrentDraft(loadedProjectPath);
      }
      memoryStore.clearSessionMemory();
      editingSessionId = sessionId;
      if (!selectedCustom && selectedBuiltIn === 'session') {
        content = '';
        savedContent = '';
        draftRevision = null;
        editMode = false;
        saveState = 'idle';
        loadingDocument = true;
      }
      const expectedSession = sessionId;
      const load = (sessionId ? memoryStore.loadSessionMemory(sessionId) : Promise.resolve()).then(
        () => {
          if ((sessionStore.activeSessionId ?? null) !== expectedSession) return;
          loadingDocument = false;
          if (!selectedCustom && selectedBuiltIn === 'session') {
            const file = memoryStore.session;
            content = file?.content ?? '';
            savedContent = file?.content ?? '';
            draftRevision = file?.revision ?? null;
            if (loadedProjectPath) restoreHeldDraft(loadedProjectPath, 'session', null);
          }
        },
      );
      projectLoadPromise = load;
    }
  });

  $effect(() => {
    if (!selectedCustom && !isDirty && !editMode) {
      const file = getBuiltInFile(selectedBuiltIn);
      if (file) {
        content = file.content;
        savedContent = file.content;
        draftRevision = file.revision;
      }
    }
  });

  $effect(() => {
    if (!isDirty && strandedDrafts.length === 0) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  });

  onMount(() => {
    void loadExternalMemoryProviders();
    void loadSemanticStatus();
    const flushWhenHidden = () => {
      if (
        document.visibilityState === 'hidden' &&
        isDirty &&
        loadedProjectPath === projectStore.currentPath &&
        (memoryStore.settings?.autosaveEnabled ?? true)
      ) {
        void saveCurrentDocument(false);
      }
    };
    document.addEventListener('visibilitychange', flushWhenHidden);
    window.addEventListener('keydown', handleWindowKeydown);
    return () => {
      document.removeEventListener('visibilitychange', flushWhenHidden);
      window.removeEventListener('keydown', handleWindowKeydown);
      cancelAutosave();
      if (loadedProjectPath === projectStore.currentPath) {
        const action = draftExitAction({
          dirty: isDirty,
          autosaveEnabled: memoryStore.settings?.autosaveEnabled ?? true,
        });
        if (action === 'save') void saveCurrentDocument(false);
        else if (action === 'hold') holdCurrentDraft();
      }
    };
  });
</script>

<div class="memory-shell flex h-full min-h-0 min-w-0 flex-col bg-[var(--color-surface-0)]">
  <header class="memory-header flex shrink-0 flex-wrap items-start justify-between gap-x-6 gap-y-3">
    <div class="memory-heading min-w-0">
      <h3 class="memory-title">Memory</h3>
      <p class="memory-description">
        Keep the facts, preferences, and decisions worth carrying forward.
      </p>
      <div class="memory-scope">
        <KnowledgeScope scope={currentScope} description={scopeExplanation()} />
      </div>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <span class="hidden text-xs text-[var(--color-text-muted)] sm:inline"
        >{[
          memoryStore.settings?.universalMemoryEnabled,
          memoryStore.settings?.projectMemoryEnabled,
          memoryStore.workspaceScope && (memoryStore.settings?.workspaceMemoryEnabled ?? memoryStore.settings?.projectMemoryEnabled),
          memoryStore.settings?.sessionMemoryEnabled,
          memoryStore.settings?.rulesEnabled,
        ].filter(Boolean).length} sources active</span
      >
      <button
        bind:this={policyTriggerEl}
        type="button"
        class:!bg-[var(--color-surface-3)]={showPolicy}
        class="inline-flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-surface-2)]"
        onclick={() => {
          showPolicy = !showPolicy;
          if (showPolicy) void tick().then(() => policyCloseEl?.focus());
        }}
        aria-expanded={showPolicy}
      >
        <SlidersHorizontal size={14} /> Context settings
      </button>
      <button
        bind:this={newDocumentTriggerEl}
        type="button"
        class="btn btn-primary inline-flex items-center gap-2 px-3 py-2 text-xs"
        onclick={() => {
          showNewDocument = !showNewDocument;
          if (showNewDocument) {
            newDocumentScope = isUniversalSelection ? 'universal' : 'project';
            void tick().then(() => newDocumentNameEl?.focus());
          }
        }}
      >
        <Plus size={15} /> New document
      </button>
    </div>
  </header>

  <div
    class="memory-layout relative flex min-h-0 flex-1"
    class:show-document={showDocumentOnNarrow}
  >
    <aside
      class="memory-library flex shrink-0 flex-col bg-[var(--color-surface-1)]"
      aria-label="Memory sources"
    >
      <div class="px-3.5 pb-2 pt-3.5">
        <label class="relative block">
          <Search
            size={14}
            class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]"
          />
          <input
            class="input h-9 w-full text-sm"
            style="padding-left: 2.4rem;"
            placeholder="Search memory"
            bind:value={query}
            aria-label="Search memory"
          />
        </label>
      </div>

      <nav class="min-h-0 flex-1 overflow-y-auto px-2.5 pb-6 pt-2" aria-label="Memory documents">
        {#if documentsError}
          <div
            class="mb-4 rounded-lg p-3 text-xs"
            style="background: var(--color-error-bg); color: var(--color-text-primary);"
            role="alert"
          >
            <p>{documentsError}</p>
            <button
              type="button"
              class="mt-2 inline-flex items-center gap-1 font-medium text-[var(--color-error)]"
              onclick={() => {
                void memoryStore.loadDocuments();
                void memoryStore.loadUniversalDocuments();
              }}
              ><RefreshCw size={12} /> Retry document list</button
            >
          </div>
        {/if}

        <section aria-label="Project memory sources">
          <p
            class="px-3 pb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--color-text-muted)]"
          >
            This project
          </p>
          <div class="space-y-0.5">
            {#each projectBuiltIns.filter(matches) as document (document.id)}
              {@const Icon = document.icon}
              <button
                type="button"
                class="flex w-full items-start gap-2.5 rounded-lg px-3 py-2 text-left transition-colors {isSelectedBuiltIn(
                  document.id,
                )
                  ? 'memory-selected text-[var(--color-text-primary)]'
                  : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-2)]'}"
                aria-current={isSelectedBuiltIn(document.id) ? 'page' : undefined}
                onclick={() => {
                  showDocumentOnNarrow = true;
                  void applyBuiltInDocument(document.id);
                }}
              >
                <Icon
                  size={15}
                  class="mt-0.5 shrink-0 {isSelectedBuiltIn(document.id)
                    ? 'text-[var(--color-accent)]'
                    : 'text-[var(--color-text-muted)]'}"
                />
                <span class="min-w-0 flex-1">
                  <span class="block truncate text-[13px] font-medium leading-snug"
                    >{sourceTitle(document.id)}</span
                  >
                  <span class="mt-0.5 block truncate text-[11.5px] text-[var(--color-text-muted)]"
                    >{document.description}</span
                  >
                </span>
              </button>
            {/each}

            {#each ['memory', 'rules'] as kind (kind)}
              {@const docs = customProjectDocuments.filter(
                (d) => d.kind === kind && matches(d),
              )}
              {#if docs.length}
                <button
                  type="button"
                  aria-expanded={!collapsedGroups[`project:${kind}`]}
                  class="flex w-full items-center gap-1.5 px-3 pb-1 pt-2.5 text-[10.5px] font-bold uppercase tracking-[0.08em] text-[var(--color-text-muted)]"
                  onclick={() => toggleGroup(`project:${kind}`)}
                >
                  <ChevronRight
                    size={12}
                    class="shrink-0 transition-transform {collapsedGroups[`project:${kind}`]
                      ? ''
                      : 'rotate-90'}"
                  />
                  {kind === 'rules' ? 'Rule files' : 'Memory files'}
                  <span class="font-medium normal-case tracking-normal">({docs.length})</span>
                </button>
                {#if !collapsedGroups[`project:${kind}`]}
                  {#each docs as document (`project:${document.kind}:${document.name}`)}
                    <button
                      type="button"
                      class="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] transition-colors {isSelectedCustom(
                        document,
                      )
                        ? 'memory-selected text-[var(--color-text-primary)]'
                        : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-2)]'}"
                      aria-current={isSelectedCustom(document) ? 'page' : undefined}
                      onclick={() => {
                        showDocumentOnNarrow = true;
                        void selectCustomDocument(document);
                      }}
                    >
                      {#if document.kind === 'rules'}
                        <BookOpen
                          size={14}
                          class="shrink-0 {isSelectedCustom(document)
                            ? 'text-[var(--color-accent)]'
                            : 'text-[var(--color-text-muted)]'}"
                        />
                      {:else}
                        <FileText
                          size={14}
                          class="shrink-0 {isSelectedCustom(document)
                            ? 'text-[var(--color-accent)]'
                            : 'text-[var(--color-text-muted)]'}"
                        />
                      {/if}
                      <span class="min-w-0 flex-1 truncate">{document.name.replace(/\.md$/i, '')}</span>
                    </button>
                  {/each}
                {/if}
              {/if}
            {/each}
          </div>
        </section>

        <section class="mt-6" aria-label="Workspace memory sources">
          <p class="px-3 pb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--color-text-muted)]">Workspace</p>
          {#if memoryStore.workspaceScope}
            {#each workspaceBuiltIns.filter(matches) as document (document.id)}
              <button type="button" class="flex w-full items-start gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] {isSelectedBuiltIn(document.id) ? 'memory-selected' : 'hover:bg-[var(--color-surface-2)]'}" aria-current={isSelectedBuiltIn(document.id) ? 'page' : undefined} onclick={() => { showDocumentOnNarrow = true; void applyBuiltInDocument(document.id); }}>
                <document.icon size={15} class="mt-0.5 shrink-0" />
                <span class="min-w-0"><span class="block font-medium">{document.title}</span><span class="block text-[11.5px] text-[var(--color-text-muted)]">{document.description}</span></span>
              </button>
            {/each}
          {:else}
            <p class="px-3 py-2 text-xs text-[var(--color-text-muted)]">No registered workspace for this project.</p>
          {/if}
        </section>
        <section class="mt-6" aria-label="Session memory sources">
          <p class="px-3 pb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--color-text-muted)]">Session</p>
          {#each sessionBuiltIns.filter(matches) as document (document.id)}
            <button type="button" class="flex w-full items-start gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] {isSelectedBuiltIn(document.id) ? 'memory-selected' : 'hover:bg-[var(--color-surface-2)]'}" aria-current={isSelectedBuiltIn(document.id) ? 'page' : undefined} onclick={() => { showDocumentOnNarrow = true; void applyBuiltInDocument(document.id); }}>
              <document.icon size={15} class="mt-0.5 shrink-0" />
              <span class="min-w-0"><span class="block font-medium">{document.title}</span><span class="block text-[11.5px] text-[var(--color-text-muted)]">{document.description}</span></span>
            </button>
          {/each}
        </section>
        <section class="mt-6" aria-label="Universal memory sources">
          <p
            class="px-3 pb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--color-text-muted)]"
          >
            Universal
          </p>
          <div class="space-y-0.5">
            {#each universalBuiltIns.filter(matches) as document (document.id)}
              {@const Icon = document.icon}
              <button
                type="button"
                class="flex w-full items-start gap-2.5 rounded-lg px-3 py-2 text-left transition-colors {isSelectedBuiltIn(
                  document.id,
                )
                  ? 'memory-selected text-[var(--color-text-primary)]'
                  : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-2)]'}"
                aria-current={isSelectedBuiltIn(document.id) ? 'page' : undefined}
                onclick={() => {
                  showDocumentOnNarrow = true;
                  void applyBuiltInDocument(document.id);
                }}
              >
                <Icon
                  size={15}
                  class="mt-0.5 shrink-0 {isSelectedBuiltIn(document.id)
                    ? 'text-[var(--color-accent)]'
                    : 'text-[var(--color-text-muted)]'}"
                />
                <span class="min-w-0 flex-1">
                  <span class="block truncate text-[13px] font-medium leading-snug"
                    >{sourceTitle(document.id)}</span
                  >
                  <span class="mt-0.5 block truncate text-[11.5px] text-[var(--color-text-muted)]"
                    >{document.description}</span
                  >
                </span>
              </button>
            {/each}

            {#each ['memory', 'rules'] as kind (kind)}
              {@const docs = customUniversalDocuments.filter(
                (d) => d.kind === kind && matches(d),
              )}
              {#if docs.length}
                <button
                  type="button"
                  aria-expanded={!collapsedGroups[`universal:${kind}`]}
                  class="flex w-full items-center gap-1.5 px-3 pb-1 pt-2.5 text-[10.5px] font-bold uppercase tracking-[0.08em] text-[var(--color-text-muted)]"
                  onclick={() => toggleGroup(`universal:${kind}`)}
                >
                  <ChevronRight
                    size={12}
                    class="shrink-0 transition-transform {collapsedGroups[`universal:${kind}`]
                      ? ''
                      : 'rotate-90'}"
                  />
                  {kind === 'rules' ? 'Rule files' : 'Memory files'}
                  <span class="font-medium normal-case tracking-normal">({docs.length})</span>
                </button>
                {#if !collapsedGroups[`universal:${kind}`]}
                  {#each docs as document (`universal:${document.kind}:${document.name}`)}
                    <button
                      type="button"
                      class="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] transition-colors {isSelectedCustom(
                        document,
                      )
                        ? 'memory-selected text-[var(--color-text-primary)]'
                        : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-2)]'}"
                      aria-current={isSelectedCustom(document) ? 'page' : undefined}
                      onclick={() => {
                        showDocumentOnNarrow = true;
                        void selectCustomDocument(document);
                      }}
                    >
                      {#if document.kind === 'rules'}
                        <BookOpen
                          size={14}
                          class="shrink-0 {isSelectedCustom(document)
                            ? 'text-[var(--color-accent)]'
                            : 'text-[var(--color-text-muted)]'}"
                        />
                      {:else}
                        <FileText
                          size={14}
                          class="shrink-0 {isSelectedCustom(document)
                            ? 'text-[var(--color-accent)]'
                            : 'text-[var(--color-text-muted)]'}"
                        />
                      {/if}
                      <span class="min-w-0 flex-1 truncate">{document.name.replace(/\.md$/i, '')}</span>
                    </button>
                  {/each}
                {/if}
              {/if}
            {/each}
          </div>
        </section>
      </nav>
    </aside>

    <div class="memory-detail flex min-h-0 min-w-0 flex-1 flex-col">
      {#if showNewDocument}
        <div class="memory-new-doc bg-[var(--color-surface-1)] px-8 py-3.5">
          <div class="mx-auto flex max-w-4xl flex-wrap items-center gap-2.5">
            <FilePlus2 size={15} class="shrink-0 text-[var(--color-accent)]" />
            <input
              bind:this={newDocumentNameEl}
              class="input h-9 min-w-44 flex-1 text-sm"
              placeholder="Name this document"
              aria-label="Memory document name"
              bind:value={newDocumentName}
              onkeydown={(event) => {
                if (event.key === 'Enter') void createDocument();
              }}
            />
            <div
              class="flex rounded-lg bg-[var(--color-surface-2)] p-0.5"
              role="group"
              aria-label="Document scope"
            >
              {#each ['project', 'universal'] as scope (scope)}
                <button
                  type="button"
                  class="rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors {newDocumentScope ===
                  scope
                    ? 'bg-[var(--color-surface-0)] text-[var(--color-text-primary)]'
                    : 'text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]'}"
                  onclick={() => (newDocumentScope = scope as 'project' | 'universal')}
                  >{scope === 'project' ? 'Project' : 'Universal'}</button
                >
              {/each}
            </div>
            <div
              class="flex rounded-lg bg-[var(--color-surface-2)] p-0.5"
              role="group"
              aria-label="Document type"
            >
              {#each ['memory', 'rules'] as kind (kind)}
                <button
                  type="button"
                  class="rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors {newDocumentKind ===
                  kind
                    ? 'bg-[var(--color-surface-0)] text-[var(--color-text-primary)]'
                    : 'text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]'}"
                  onclick={() => (newDocumentKind = kind as 'memory' | 'rules')}
                  >{kind === 'memory' ? 'Memory' : 'Rule'}</button
                >
              {/each}
            </div>
            <button
              type="button"
              class="btn btn-primary h-9 px-3.5 text-xs"
              onclick={() => void createDocument()}>Create</button
            >
            <button
              type="button"
              class="rounded-lg p-2 text-[var(--color-text-muted)] hover:bg-[var(--color-surface-2)]"
              onclick={() => {
                showNewDocument = false;
                void tick().then(() => newDocumentTriggerEl?.focus());
              }}
              aria-label="Close new document"><X size={15} /></button
            >
          </div>
        </div>
      {/if}

      <div
        class="memory-document-heading flex shrink-0 flex-wrap items-center justify-between gap-4 px-8 pb-4 pt-6"
      >
        <div class="min-w-0">
          <div class="flex items-center gap-2.5">
            <button
              type="button"
              class="memory-back rounded-lg p-1.5 text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-2)]"
              aria-label="Back to memory sources"
              onclick={() => (showDocumentOnNarrow = false)}><ArrowLeft size={16} /></button
            >
            <h4 class="truncate text-lg font-semibold text-[var(--color-text-primary)]">
              {currentTitle()}
            </h4>
            <span
              class="rounded-md bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--color-text-secondary)]"
              >{currentBadgeLabel()}</span
            >
          </div>
          <p class="mt-1 truncate text-xs text-[var(--color-text-muted)]">
            {currentDescription()} · {formatDate(currentFile()?.lastModified)}
          </p>
        </div>
        <div class="flex shrink-0 items-center gap-2" aria-live="polite">
          {#if saveState === 'saving'}
            <span
              class="hidden items-center gap-1.5 text-xs text-[var(--color-text-muted)] sm:inline-flex"
              ><LoaderCircle size={13} class="animate-spin" /> Saving…</span
            >
          {:else if saveState === 'saved' && !isDirty}
            <span
              class="hidden items-center gap-1.5 text-xs text-[var(--color-success)] sm:inline-flex"
              ><Check size={13} /> Saved</span
            >
          {:else if isDirty}
            <span class="hidden text-xs text-[var(--color-warning)] sm:inline">Unsaved changes</span
            >
          {/if}
          {#if selectedCustom && !editMode}
            <button
              type="button"
              class="rounded-lg p-2 text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-error-bg)] hover:text-[var(--color-error)]"
              aria-label="Delete document"
              title="Delete document"
              onclick={() => void deleteCurrentCustomDocument()}
            >
              <Trash2 size={14} />
            </button>
          {/if}
          {#if editMode}
            <button
              type="button"
              class="rounded-lg px-3 py-2 text-xs font-medium text-[var(--color-text-muted)] hover:bg-[var(--color-surface-2)]"
              onclick={discardChanges}>Cancel</button
            >
            <button
              type="button"
              class="btn btn-primary inline-flex items-center gap-1.5 px-3 py-2 text-xs"
              onclick={() => void saveCurrentDocument(false)}
              disabled={saveState === 'saving' || overBudget}><Save size={14} /> Save</button
            >
          {:else}
            <button
              type="button"
              class="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-surface-2)] px-3 py-2 text-xs font-medium text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)] disabled:opacity-45"
              onclick={() => {
                editMode = true;
                saveState = isDirty ? 'dirty' : 'idle';
              }}
              disabled={!currentFile()?.exists && !selectedCustom}><Pencil size={14} /> Edit</button
            >
          {/if}
        </div>
      </div>

      {#if strandedDraft}
        <div
          class="mx-8 mb-3 rounded-lg px-4 py-3"
          style="background: var(--color-warning-bg);"
          role="alert"
        >
          <div class="flex flex-wrap items-center gap-3">
            <AlertTriangle size={16} class="shrink-0 text-[var(--color-warning)]" />
            <p class="min-w-56 flex-1 text-xs leading-5 text-[var(--color-text-primary)]">
              An unsaved draft for “{strandedDraft.title}” is being held from
              {strandedDraft.builtIn === 'session'
                ? 'a previous conversation in '
                : ''}{projectDisplayName(strandedDraft.projectPath)}. It was not carried into the
              current project context.
              {#if strandedDrafts.length > 1}
                {strandedDrafts.length - 1} more draft{strandedDrafts.length === 2 ? '' : 's'} are also
                held.
              {/if}
            </p>
            <button
              type="button"
              class="rounded-lg px-3 py-1.5 text-xs font-semibold hover:brightness-110"
              style="background: var(--color-warning); color: var(--color-surface-0);"
              onclick={() => void recoverStrandedDraft()}>Return and recover</button
            >
            <button
              type="button"
              class="rounded-lg px-3 py-1.5 text-xs font-medium text-[var(--color-warning)] hover:bg-[var(--color-surface-2)]"
              onclick={discardStrandedDraft}>Discard draft</button
            >
          </div>
        </div>
      {/if}

      {#if !selectedCustom && selectedBuiltIn === 'workspace' && memoryStore.inheritedWorkspaceDocuments.length}
        <details class="mx-8 mb-3 rounded-lg border border-[var(--color-border)] p-3">
          <summary class="text-xs font-medium">Inherited workspace documents (read-only)</summary>
          <p class="py-2 text-xs text-[var(--color-text-muted)]">These existing shared documents remain in workspace context. Editing or deleting extra workspace documents is not available here yet.</p>
          {#each memoryStore.inheritedWorkspaceDocuments as name (name)}
            <button type="button" class="block px-2 py-1 text-xs text-[var(--color-accent)]" onclick={() => void openInheritedWorkspaceDocument(name)}>{name}</button>
          {/each}
          {#if inheritedPreview}
            <textarea readonly class="input mt-2 min-h-24 w-full text-xs" aria-label={'Inherited document ' + inheritedPreview.name} value={inheritedPreview.content}></textarea>
          {/if}
          {#if inheritedPreviewError}<p role="alert" class="text-xs text-[var(--color-error)]">{inheritedPreviewError}</p>{/if}
        </details>
      {/if}
      {#if recoveredWorkflowDraft && !selectedCustom && (selectedBuiltIn === 'project-preferences' || selectedBuiltIn === 'workspace-preferences')}
        <details class="mx-8 mb-3 rounded-lg border border-[var(--color-border)] p-3">
          <summary class="text-xs font-medium">Recovered unsaved workflow preferences from Agent behavior</summary>
          <p class="py-2 text-xs text-[var(--color-text-muted)]">Review and copy only the text you want into this selected scope. Nothing was saved or copied automatically.</p>
          <textarea readonly class="input w-full min-h-24 text-xs" aria-label="Recovered workflow draft" value={recoveredWorkflowDraft}></textarea>
        </details>
      {/if}
      {#if memoryStore.conflict}
        <div
          class="mx-8 mb-3 rounded-lg px-4 py-3"
          style="background: var(--color-warning-bg);"
          role="alert"
        >
          <div class="flex flex-wrap items-center gap-3">
            <AlertTriangle size={16} class="shrink-0 text-[var(--color-warning)]" />
            <p class="min-w-56 flex-1 text-xs leading-5 text-[var(--color-text-primary)]">
              A newer version was saved elsewhere. Your draft is still here; choose which version
              should win.
            </p>
            <button
              type="button"
              class="rounded-lg px-3 py-1.5 text-xs font-medium text-[var(--color-warning)] hover:bg-[var(--color-surface-2)]"
              onclick={loadRemoteVersion}>Load newer version</button
            >
            <button
              type="button"
              class="rounded-lg px-3 py-1.5 text-xs font-semibold hover:brightness-110"
              style="background: var(--color-warning); color: var(--color-surface-0);"
              onclick={keepLocalVersion}>Keep my draft</button
            >
          </div>
        </div>
      {:else if activeError}
        <div
          class="mx-8 mb-3 rounded-lg px-4 py-2.5"
          style="background: var(--color-error-bg);"
          role="alert"
        >
          <div class="flex items-center gap-3">
            <AlertTriangle size={15} class="shrink-0 text-[var(--color-error)]" />
            <p class="min-w-0 flex-1 text-xs text-[var(--color-text-primary)]">{activeError}</p>
            <button
              type="button"
              class="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[var(--color-error)] hover:bg-[var(--color-surface-2)]"
              onclick={() => void retryActiveOperation()}
              ><RefreshCw size={13} /> {saveState === 'error' ? 'Retry save' : 'Retry load'}</button
            >
          </div>
        </div>
      {/if}

      {#if overBudget}
        <div
          class="mx-8 mb-3 rounded-lg px-4 py-2 text-xs text-[var(--color-text-primary)]"
          style="background: var(--color-error-bg);"
          role="alert"
        >
          This draft is {formatBytes(contentBytes - byteLimit)} over the configured document limit. Increase
          the limit or shorten the document before saving.
        </div>
      {/if}

      {#if loadingDocument}
        <div class="flex flex-1 items-center justify-center text-sm text-[var(--color-text-muted)]">
          Opening document…
        </div>
      {:else if !currentFile()?.exists && !selectedCustom}
        {@const copy = emptyStateCopy()}
        <div class="flex flex-1 items-center justify-center p-8">
          <div class="max-w-sm text-center">
            <Sparkles size={24} class="mx-auto mb-3 text-[var(--color-accent)]" />
            <h5 class="text-base font-semibold text-[var(--color-text-primary)]">
              {copy.heading}
            </h5>
            <p class="mt-2 text-sm leading-6 text-[var(--color-text-muted)]">
              {copy.body}
            </p>
            <button
              type="button"
              class="btn btn-primary mt-5 inline-flex items-center gap-2 px-4 py-2 text-sm"
              onclick={() => void initializeCurrentDocument()}
              disabled={selectedBuiltIn === 'session' && !sessionStore.activeSessionId}
              ><Plus size={15} /> Initialize</button
            >
          </div>
        </div>
      {:else if editMode}
        <div class="memory-reading-area min-h-0 flex-1 overflow-y-auto">
          <div class="memory-editor-page">
            <DocumentEditor
              value={content}
              bind:mode={editorMode}
              label={`Edit ${currentTitle()}`}
              sourceLabel={`Source of ${currentTitle()}`}
              onchange={(value) => {
                content = value;
                scheduleAutosave();
              }}
            />
          </div>
        </div>
        <div
          id="memory-save-hint"
          class="memory-save-hint flex shrink-0 items-center justify-between bg-[var(--color-surface-1)] px-8 py-2.5 text-[11px] text-[var(--color-text-muted)]"
        >
          <span
            >Markdown · {formatShortcut('Mod+S')} saves · {memoryStore.settings?.autosaveEnabled
              ? `autosave after ${(memoryStore.settings.autosaveDelayMs / 1000).toFixed(1)}s`
              : `autosave off · only Save or ${formatShortcut('Mod+S')} writes to disk`}</span
          ><span
            >{content.split(/\s+/).filter(Boolean).length.toLocaleString()} words · {formatBytes(
              contentBytes,
            )}</span
          >
        </div>
      {:else}
        <article class="memory-reading-area min-h-0 flex-1 overflow-y-auto">
          <div class="memory-paper kory-document">
            {@html renderedContent}
          </div>
        </article>
      {/if}
    </div>

    {#if showPolicy}
      <aside
        class="memory-policy absolute inset-y-0 right-0 z-30 w-[344px] max-w-full overflow-y-auto bg-[var(--color-surface-1)] p-6"
        aria-label="Memory context policy"
      >
        <div class="flex items-start justify-between gap-3">
          <div>
            <h4 class="text-base font-semibold text-[var(--color-text-primary)]">
              Context settings
            </h4>
            <p class="mt-1 text-xs leading-5 text-[var(--color-text-muted)]">
              Choose what agents receive automatically.
            </p>
          </div>
          <button
            bind:this={policyCloseEl}
            type="button"
            class="rounded-lg p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-surface-3)]"
            onclick={() => {
              showPolicy = false;
              void tick().then(() => policyTriggerEl?.focus());
            }}
            aria-label="Close context policy"><X size={16} /></button
          >
        </div>
        {#if settingsError}
          <div
            class="mt-4 rounded-lg p-3 text-xs"
            style="background: var(--color-error-bg); color: var(--color-text-primary);"
            role="alert"
          >
            <p>{settingsError}</p>
            <button
              type="button"
              class="mt-2 inline-flex items-center gap-1 font-medium text-[var(--color-error)]"
              onclick={() => void memoryStore.loadSettings()}
              ><RefreshCw size={12} /> Retry policy</button
            >
          </div>
        {/if}

        <div class="mt-6 space-y-7">
          <section aria-label="Active memory sources">
            <h5
              class="mb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--color-text-muted)]"
            >
              Active sources
            </h5>
            <div class="space-y-0.5">
              <SettingsSwitch
                checked={memoryStore.settings?.projectMemoryEnabled ?? true}
                label="Project memory"
                description={projectScope}
                onchange={() => toggleSetting('projectMemoryEnabled')}
                flat
              />
              {#if memoryStore.workspaceScope}
                <SettingsSwitch checked={memoryStore.settings?.workspaceMemoryEnabled ?? memoryStore.settings?.projectMemoryEnabled ?? true} label="Workspace memory" description={memoryStore.workspaceScope.name + ' · shared memory only'} onchange={() => toggleSetting('workspaceMemoryEnabled')} flat />
              {/if}
              <SettingsSwitch
                checked={memoryStore.settings?.rulesEnabled ?? true}
                label="Rules &amp; conventions"
                description="Project and universal rules"
                onchange={() => toggleSetting('rulesEnabled')}
                flat
              />
              <SettingsSwitch
                checked={memoryStore.settings?.sessionMemoryEnabled ?? true}
                label="Session memory"
                description="This conversation only"
                onchange={() => toggleSetting('sessionMemoryEnabled')}
                flat
              />
              <SettingsSwitch
                checked={memoryStore.settings?.universalMemoryEnabled ?? true}
                label="Universal memory"
                description="Personal memory and preferences across projects"
                onchange={() => toggleSetting('universalMemoryEnabled')}
                flat
              />
              <SettingsSwitch
                checked={memoryStore.settings?.autoIncludeInContext ?? true}
                label="Include automatically"
                description="Add enabled sources to agent context"
                onchange={() => toggleSetting('autoIncludeInContext')}
                flat
              />
              <SettingsSwitch
                checked={memoryStore.settings?.learnFromChats ?? true}
                label="Learn from chats"
                description="Save clear facts, preferences and rules with Undo. Domain preferences go to manager notes. Ask before saving uncertain statements."
                onchange={() => toggleSetting('learnFromChats')}
                flat
              />
              <SettingsSwitch
                checked={memoryStore.settings?.agentMemoryEnabled ?? true}
                label="Agents can update memory"
                description="Allow chat learning and memory tools to write to enabled sources"
                onchange={() => toggleSetting('agentMemoryEnabled')}
                flat
              />
            </div>
          </section>

          <section>
            <h5
              class="mb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--color-text-muted)]"
            >
              Memory token budget
            </h5>
            <p class="text-xs leading-5 text-[var(--color-text-muted)]">
              Bounds context injection without restricting what you can save.
            </p>
            <div class="mt-2">
              <SettingsSwitch
                checked={memoryStore.settings?.maxContextTokensEnabled ?? true}
                label="Limit injected memory"
                description="Off injects enabled sources without a token cap"
                onchange={() => toggleSetting('maxContextTokensEnabled')}
                flat
              />
            </div>
            {#if memoryStore.settings?.maxContextTokensEnabled ?? true}
              <div class="mt-2.5">
                <NumberStepper
                  value={memoryStore.settings?.maxContextTokens ?? 2000}
                  min={100}
                  max={100000}
                  step={100}
                  label="Memory token budget"
                  onchange={(value) => void memoryStore.saveSettings({ maxContextTokens: value })}
                />
              </div>
            {/if}
          </section>

          <section>
            <h5
              class="mb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--color-text-muted)]"
            >
              Semantic recall
            </h5>
            <p class="text-xs leading-5 text-[var(--color-text-muted)]">
              When memory exceeds the budget above, recall selects parts relevant to the current
              task. A local server keeps embeddings on this device.
            </p>
            <div class="mt-3">
              <span class="text-xs font-medium text-[var(--color-text-secondary)]">Recall mode</span
              >
              <div class="mt-1.5">
                <KorySelect
                  value={memoryStore.settings?.semanticMemoryMode ?? ''}
                  onchange={(value: string) => {
                    void memoryStore.saveSettings({
                      semanticMemoryMode: value as '' | 'off' | 'local' | 'custom',
                    });
                    void loadSemanticStatus();
                  }}
                  options={[
                    {
                      value: '',
                      label: 'Automatic',
                      description: 'Use a configured provider integration when one is enabled',
                    },
                    {
                      value: 'off',
                      label: 'Lexical only',
                      description: 'Word matching, fully offline',
                    },
                    {
                      value: 'local',
                      label: 'Local server',
                      description: 'On-device embeddings via Ollama — nothing leaves this machine',
                    },
                    {
                      value: 'custom',
                      label: 'Custom endpoint',
                      description: 'OpenAI-compatible embeddings API; content is sent to that endpoint',
                    },
                  ]}
                />
              </div>
            </div>
            {#if memoryStore.settings?.semanticMemoryMode === 'local'}
              <div class="mt-3 text-xs leading-5">
                {#if semanticStatus?.local.available}
                  <p class="text-[var(--color-text-secondary)]">
                    Local server detected — <span class="font-medium"
                      >{semanticStatus.local.model}</span
                    >
                    ({semanticStatus.local.dimensions} dimensions) at {semanticStatus.local.endpoint}.
                    Recall runs entirely on this device.
                  </p>
                {:else if semanticStatus}
                  <p class="text-[var(--color-text-muted)]">
                    {#if semanticStatus.local.reason === 'no-model'}
                      Ollama is running, but no embedding model is installed. Run
                      <code class="text-[var(--color-text-secondary)]"
                        >ollama pull nomic-embed-text</code
                      >
                      to enable local semantic recall.
                    {:else}
                      No local embedding server detected. Install Ollama and run
                      <code class="text-[var(--color-text-secondary)]"
                        >ollama pull nomic-embed-text</code
                      >; recall falls back to lexical matching until then.
                    {/if}
                  </p>
                {/if}
              </div>
            {/if}
            {#if memoryStore.settings?.semanticMemoryMode === 'custom'}
              <div class="mt-3 space-y-3">
                <div>
                  <span class="text-xs font-medium text-[var(--color-text-secondary)]"
                    >Endpoint</span
                  >
                  <input
                    type="text"
                    class="input mt-1.5 w-full px-3 py-2 text-xs text-[var(--color-text-primary)]"
                    placeholder="https://api.example.com/v1/embeddings"
                    value={memoryStore.settings?.semanticMemoryEndpoint ?? ''}
                    onchange={(e) =>
                      void memoryStore.saveSettings({
                        semanticMemoryEndpoint: (e.target as HTMLInputElement).value,
                      })}
                  />
                </div>
                <div>
                  <span class="text-xs font-medium text-[var(--color-text-secondary)]">Model</span>
                  <input
                    type="text"
                    class="input mt-1.5 w-full px-3 py-2 text-xs text-[var(--color-text-primary)]"
                    placeholder="text-embedding-3-small"
                    value={memoryStore.settings?.semanticMemoryModel ?? ''}
                    onchange={(e) =>
                      void memoryStore.saveSettings({
                        semanticMemoryModel: (e.target as HTMLInputElement).value,
                      })}
                  />
                </div>
                <p class="text-xs leading-5 text-[var(--color-text-muted)]">
                  The API key is read from the <code>KORY_EMBEDDING_API_KEY</code> environment
                  variable and never stored in the settings file.
                  {semanticStatus && !semanticStatus.custom.hasKey
                    ? 'No key is currently set — remote endpoints that require one will fall back to lexical recall.'
                    : ''}
                </p>
              </div>
            {/if}
          </section>

          <section>
            <h5
              class="mb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--color-text-muted)]"
            >
              External mirroring
            </h5>
            <p class="text-xs leading-5 text-[var(--color-text-muted)]">
              Optionally mirror memories to Mem0 or Letta. Local files remain the source of truth.
            </p>
            <div class="mt-2">
              <SettingsSwitch
                checked={memoryStore.settings?.externalMemoryEnabled ?? false}
                label="Use external memory"
                description="Off by default: external providers bill per operation and store content off-machine"
                onchange={() => toggleSetting('externalMemoryEnabled')}
                flat
              />
            </div>
            {#if memoryStore.settings?.externalMemoryEnabled}
              <div class="mt-3 space-y-3">
                <label class="block">
                  <span class="text-xs font-medium text-[var(--color-text-secondary)]"
                    >Provider</span
                  >
                  <div class="mt-1.5">
                    <KorySelect
                      value={memoryStore.settings?.externalMemoryProvider ?? ''}
                      onchange={(value: string) =>
                        void memoryStore.saveSettings({ externalMemoryProvider: value })}
                      options={[
                        { value: '', label: 'Select a provider' },
                        ...externalMemoryProviders.map((provider) => ({
                          value: provider.provider,
                          label: provider.connected
                            ? provider.provider === 'mem0'
                              ? 'Mem0'
                              : 'Letta'
                            : `${provider.provider === 'mem0' ? 'Mem0' : 'Letta'} (not connected)`,
                          disabled: !provider.connected,
                          description: provider.scopeRequired
                            ? 'Requires a Letta agent id as the scope'
                            : undefined,
                        })),
                      ]}
                      placeholder="Select a provider"
                    />
                  </div>
                  <span class="mt-1 block text-[11px] text-[var(--color-text-muted)]">
                    {#if !externalMemoryProviders.some((provider) => provider.connected)}
                      No external memory provider is connected yet. Add a key for Mem0 or Letta in
                      Providers &amp; models.
                    {:else if selectedExternalNeedsScope}
                      Letta stores memories against a Letta agent. Paste that agent id below.
                    {/if}
                  </span>
                </label>

                {#if selectedExternalNeedsScope}
                  <label class="block">
                    <span class="text-xs font-medium text-[var(--color-text-secondary)]">
                      Letta agent id
                    </span>
                    <input
                      type="text"
                      class="input mt-1.5 w-full px-3 py-2 text-sm text-[var(--color-text-primary)]"
                      placeholder="agent-..."
                      value={memoryStore.settings?.externalMemoryScope ?? ''}
                      oninput={(event) =>
                        void memoryStore.saveSettings({
                          externalMemoryScope: (event.currentTarget as HTMLInputElement).value,
                        })}
                    />
                  </label>
                {/if}

                <SettingsSwitch
                  checked={memoryStore.settings?.externalMemoryInContext ?? false}
                  label="Include recalled memories in agent context"
                  description="Agents see relevant external memories automatically"
                  onchange={() => toggleSetting('externalMemoryInContext')}
                  flat
                />
              </div>
            {/if}
          </section>

          <section>
            <h5
              class="mb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--color-text-muted)]"
            >
              Editor behavior
            </h5>
            <div class="mt-1 space-y-0.5">
              <SettingsSwitch
                checked={memoryStore.settings?.autosaveEnabled ?? true}
                label="Autosave drafts"
                description={`On saves while editing. When off, only Save or ${formatShortcut('Mod+S')} writes to disk`}
                onchange={() => toggleSetting('autosaveEnabled')}
                flat
              />
              <SettingsSwitch
                checked={memoryStore.settings?.documentSizeLimitEnabled ?? true}
                label="Document budget"
                description="Reject oversized saves instead of truncating them"
                onchange={() => toggleSetting('documentSizeLimitEnabled')}
                flat
              />
            </div>
            {#if memoryStore.settings?.autosaveEnabled ?? true}
              <div class="mt-3">
                <p class="mb-1.5 text-xs font-medium text-[var(--color-text-secondary)]">
                  Autosave delay
                </p>
                <KorySelect
                  compact
                  value={String(memoryStore.settings?.autosaveDelayMs ?? 1500)}
                  options={autosaveOptions}
                  label="Memory autosave delay"
                  onchange={(value) => memoryStore.saveSettings({ autosaveDelayMs: Number(value) })}
                />
              </div>
            {/if}
            {#if memoryStore.settings?.documentSizeLimitEnabled ?? true}
              <div class="mt-3">
                <p class="mb-1.5 text-xs font-medium text-[var(--color-text-secondary)]">
                  Maximum document size
                </p>
                <NumberStepper
                  compact
                  value={memoryStore.settings?.maxDocumentBytes ?? 1_000_000}
                  min={16384}
                  max={5000000}
                  step={65536}
                  label="Maximum memory document size in bytes"
                  valueText={formatBytes(memoryStore.settings?.maxDocumentBytes ?? 1_000_000)}
                  onchange={(value) => void memoryStore.saveSettings({ maxDocumentBytes: value })}
                />
                <p class="mt-1.5 text-[11px] leading-4 text-[var(--color-text-muted)]">
                  Current limit: {formatBytes(memoryStore.settings?.maxDocumentBytes ?? 1_000_000)}.
                  The field accepts exact bytes.
                </p>
              </div>
            {/if}
          </section>

          <div class="pt-1">
            <button
              type="button"
              class="inline-flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-error-bg)] hover:text-[var(--color-error)]"
              onclick={() => void memoryStore.resetSettings()}
              ><RotateCcw size={14} /> Reset policy</button
            >
          </div>
        </div>
      </aside>
    {/if}
  </div>
</div>

<style>
  .memory-shell {
    container: memory / inline-size;
  }
  .memory-library {
    width: 264px;
    min-height: 0;
  }
  .memory-selected {
    background: var(--color-surface-3);
  }
  .memory-back {
    display: none;
  }
  .memory-reading-area {
    padding: 16px 32px 48px;
    background: var(--color-surface-0);
  }
  .memory-paper {
    max-width: 760px;
    min-height: 320px;
    margin: 0 auto;
    padding: 8px 0 24px;
  }
  /*
   * The rendered document reads in one shade of the theme. `document.css` lifts
   * headings and bold text to `--color-text-primary`, which is a distinctly
   * lighter (and in tinted themes, bluer) color than the body copy, so a memory
   * document looked like it was painted in two colors. Hierarchy here comes from
   * size and weight only; every text element inherits the pane's one shade.
   */
  .memory-paper :global(h1),
  .memory-paper :global(h2),
  .memory-paper :global(h3),
  .memory-paper :global(h4),
  .memory-paper :global(h5),
  .memory-paper :global(h6),
  .memory-paper :global(strong),
  .memory-paper :global(th) {
    color: inherit;
  }
  .memory-editor-page {
    max-width: 920px;
    margin: 0 auto;
  }
  .memory-header {
    padding: 24px 32px 18px;
  }
  .memory-heading {
    flex: 1 1 320px;
  }
  .memory-title {
    margin: 0;
    font-size: 20px;
    line-height: 1.3;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .memory-description {
    margin: 4px 0 0;
    max-width: 64ch;
    font-size: 13px;
    line-height: 1.55;
    color: var(--color-text-muted);
  }
  /* Scope picker + its info disclosure sit together under the description
     instead of the disclosure floating to the far edge of its own row. */
  .memory-scope {
    margin-top: 12px;
  }
  .memory-scope :global(.knowledge-scope-row) {
    justify-content: flex-start;
    padding: 0;
  }
  .memory-library :global(input) {
    border-color: transparent;
    background: var(--color-surface-2);
    box-shadow: none;
  }
  .memory-policy {
    box-shadow: -16px 0 36px color-mix(in srgb, var(--color-surface-0) 48%, transparent);
  }
  @container memory (max-width: 760px) {
    .memory-library {
      width: 100%;
    }
    .memory-detail {
      display: none;
    }
    .show-document .memory-library {
      display: none;
    }
    .show-document .memory-detail {
      display: flex;
    }
    .memory-back {
      display: inline-flex;
    }
    .memory-header {
      padding: 20px 16px 14px;
    }
    .memory-document-heading {
      padding: 16px 16px 12px;
    }
    .memory-new-doc,
    .memory-save-hint {
      padding-left: 16px;
      padding-right: 16px;
    }
    .memory-reading-area {
      padding: 12px 16px 32px;
    }
    .memory-paper {
      padding: 8px 0 20px;
    }
  }
</style>
