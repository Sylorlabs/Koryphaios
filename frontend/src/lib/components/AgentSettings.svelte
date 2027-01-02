<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import {
    agentSettingsStore,
    DEFAULT_AGENT_SETTINGS,
    DEFAULT_SANDBOX_SETTINGS,
  } from '$lib/stores/agent-settings.svelte';
  import SettingsSwitch from './SettingsSwitch.svelte';
  import SettingsScopeBar from './settings/SettingsScopeBar.svelte';
  import SettingsPage from './settings/SettingsPage.svelte';
  import ComputerUseSettings from './ComputerUseSettings.svelte';
  import SettingRow from './agent-settings/SettingRow.svelte';
  import SettingGroup from './agent-settings/SettingGroup.svelte';
  import SegmentedChoice from './agent-settings/SegmentedChoice.svelte';
  import PatternListEditor from './agent-settings/PatternListEditor.svelte';
  import { formatModelDisplayName } from '$lib/utils/model-picker-options';
  import {
    defaultComputerUseSettings,
    MESSAGING_TIERS,
    previewToolTier,
    type EditableToolTier,
    type ToolAccessChoice,
    type ComputerUseSettings as ComputerUseConfig,
    type MessagingPermissionLevel,
    type MessagingTierKey,
  } from '@koryphaios/shared';
  import {
    messagingCellState,
    messagingTierOverridden,
    withMessagingCell,
    withoutMessagingTier,
  } from '../utils/messaging-permissions';
  import SettingsToggle from './SettingsToggle.svelte';
  import { providersStore } from '$lib/stores/providers.svelte';
  import NumberStepper from './NumberStepper.svelte';
  import KorySelect from './KorySelect.svelte';
  import CriticModeSelect from './CriticModeSelect.svelte';
  import { resolveCriticMode, ROLE_GUIDANCE_ROLES, ROLE_GUIDANCE_LABELS, roleGuidanceSource, type RoleGuidanceRole } from '@koryphaios/shared';
  import { apiFetch } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import { goalDisplayStore } from '$lib/stores/goal-display.svelte';
  import { projectStore } from '$lib/stores/project.svelte';
  import { loadAgentEditorDraft, saveAgentEditorDraft } from '$lib/utils/unsaved-editor-drafts';
  import { toastStore } from '$lib/stores/toast.svelte';
  import Bot from 'lucide-svelte/icons/bot';
  import Shield from 'lucide-svelte/icons/shield';
  import FileText from 'lucide-svelte/icons/file-text';
  import AlertTriangle from 'lucide-svelte/icons/alert-triangle';
  import CheckCircle from 'lucide-svelte/icons/check-circle';
  import ChoiceCardGroup from './settings/ChoiceCardGroup.svelte';
  import FallbackChainSettings from './fallback-chain/FallbackChainSettings.svelte';
  import XCircle from 'lucide-svelte/icons/x-circle';
  import Save from 'lucide-svelte/icons/save';
  import RotateCcw from 'lucide-svelte/icons/rotate-ccw';
  import Plus from 'lucide-svelte/icons/plus';
  import Gavel from 'lucide-svelte/icons/gavel';
  import AlertOctagon from 'lucide-svelte/icons/alert-octagon';
  import FlaskConical from 'lucide-svelte/icons/flask-conical';
  import Globe from 'lucide-svelte/icons/globe';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import StickyNote from 'lucide-svelte/icons/sticky-note';
  import LockKeyhole from 'lucide-svelte/icons/lock-keyhole';
  import GitBranch from 'lucide-svelte/icons/git-branch';
  import Brain from 'lucide-svelte/icons/brain';
  import Route from 'lucide-svelte/icons/route';
  import Search from 'lucide-svelte/icons/search';
  import Boxes from 'lucide-svelte/icons/boxes';
  import Users from 'lucide-svelte/icons/users';

  // Props
  import { agentSkills } from './agent-settings/agent-skills-state.svelte';
  import AgentSkillsPanel from './agent-settings/AgentSkillsPanel.svelte';
  interface Props {
    onClose?: () => void;
    focusPermissions?: boolean;
    active?: boolean;
    /** Legacy navigation hook retained for callers while Skills has its own settings route. */
    onOpenSkills?: () => void;
  }

  let {
    onClose,
    focusPermissions = false,
    active = true,
    onOpenSkills: _onOpenSkills,
  }: Props = $props();

  type AdvancedGroup = 'safety' | 'agents' | 'workflow' | 'quality' | 'context' | 'research';
  const GROUP_STORAGE_KEY = 'kory.agentSettings.expandedGroups';
  const COLLAPSED_GROUPS: Record<AdvancedGroup, boolean> = {
    safety: false,
    agents: false,
    workflow: false,
    quality: false,
    context: false,
    research: false,
  };
  function loadExpandedGroups(): Record<AdvancedGroup, boolean> {
    try {
      const raw =
        typeof localStorage === 'undefined' ? null : localStorage.getItem(GROUP_STORAGE_KEY);
      const parsed = raw ? (JSON.parse(raw) as Partial<Record<AdvancedGroup, unknown>>) : {};
      const next = { ...COLLAPSED_GROUPS };
      for (const key of Object.keys(next) as AdvancedGroup[]) next[key] = parsed[key] === true;
      return next;
    } catch {
      return { ...COLLAPSED_GROUPS };
    }
  }
  let expandedGroups = $state<Record<AdvancedGroup, boolean>>(loadExpandedGroups());
  let computerUseExpanded = $state(false);
  let computerUse = $derived(agentSettingsStore.settings.computerUse ?? defaultComputerUseSettings());
  function saveComputerUse(next: ComputerUseConfig) {
    return agentSettingsStore.saveSettings({ computerUse: next }, { quietSuccess: true });
  }
  function persistExpandedGroups() {
    try {
      localStorage.setItem(GROUP_STORAGE_KEY, JSON.stringify(expandedGroups));
    } catch {
      // Storage can be unavailable (private mode); the layout still works.
    }
  }
  function toggleGroup(id: AdvancedGroup) {
    expandedGroups = { ...expandedGroups, [id]: !expandedGroups[id] };
    persistExpandedGroups();
  }

  /** Earlier builds addressed this page by section; keep those ids working. */
  const LEGACY_SECTION_GROUPS: Record<string, AdvancedGroup | 'essentials'> = {
    permissions: 'essentials',
    workflow: 'workflow',
    context: 'context',
    quality: 'quality',
    routing: 'agents',
    research: 'research',
  };

  async function openGroup(id: AdvancedGroup | 'essentials' | string, anchorId?: string) {
    const group = (LEGACY_SECTION_GROUPS[id] ?? id) as AdvancedGroup | 'essentials';
    if (group !== 'essentials' && group in expandedGroups && !expandedGroups[group]) {
      expandedGroups = { ...expandedGroups, [group]: true };
      persistExpandedGroups();
    }
    if (anchorId === 'agent-computer-use') computerUseExpanded = true;
    await tick();
    const target = document.getElementById(anchorId ?? `agent-group-${group}`);
    target?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    target?.querySelector<HTMLElement>('button, [tabindex]')?.focus({ preventScroll: true });
  }

  const ADVANCED_GROUPS: readonly {
    id: AdvancedGroup;
    title: string;
    description: string;
    icon: typeof Bot;
  }[] = [
    {
      id: 'safety',
      title: 'Permissions & safety',
      description:
        'Change limits, sandbox checks, shell command lists, per-tool access and computer use.',
      icon: LockKeyhole,
    },
    {
      id: 'agents',
      title: 'Agents & coordination',
      description:
        'Sub-agent reminders, messaging between chats, model pools, fallback chains and role guidance.',
      icon: Users,
    },
    {
      id: 'workflow',
      title: 'Workflow & planning',
      description:
        'Clarifying questions, single or multi-agent execution, goal planning and skill learning.',
      icon: GitBranch,
    },
    {
      id: 'quality',
      title: 'Quality & Critic',
      description:
        'What happens when the Critic finds a problem and how many repair rounds it gets.',
      icon: Gavel,
    },
    {
      id: 'context',
      title: 'Context & memory',
      description:
        'Prompt cache, tool output, compaction, skills in context, file access and memory.',
      icon: Brain,
    },
    {
      id: 'research',
      title: 'Research',
      description: 'Web search behaviour and multi-source research.',
      icon: Search,
    },
  ];

  const APPROVAL_PRESET_OPTIONS = [
    {
      value: 'guarded',
      label: 'Guarded',
      description: 'File edits run automatically. Risky actions ask first.',
    },
    {
      value: 'edits',
      label: 'Accept edits',
      description:
        'File edits run automatically. Other changes ask first.',
    },
    {
      value: 'ask',
      label: 'Ask',
      description:
        'Reads run automatically. Edits and other changes ask first.',
    },
    { value: 'custom', label: 'Custom', description: 'Use the approval rules below.' },
    {
      value: 'yolo',
      label: 'YOLO',
      description:
        'Skip implicit approval prompts. Explicit Ask, Block and safety checks still apply.',
    },
  ];
  const SANDBOX_OPTIONS = [
    {
      value: 'auto',
      label: 'Auto',
      description: 'Confine planning, Critic and sub-agent commands.',
    },
    {
      value: 'always',
      label: 'Always',
      description: 'Sandbox every agent shell command, including the manager’s.',
    },
    {
      value: 'off',
      label: 'Off',
      description: 'No sandbox. Mode-based approvals and catastrophic-command checks still apply.',
    },
  ];
  const SUB_AGENT_APPROVAL_OPTIONS = [
    {
      value: 'manager',
      label: 'Manager decides',
      description: 'Sub-agents inherit the chat’s permission preset.',
    },
    {
      value: 'user',
      label: 'I decide',
      description:
        'Reads and searches run freely. Edits, commands and risky actions ask first.',
    },
    {
      value: 'auto',
      label: 'Auto-approve',
      description: 'Skip routine sub-agent prompts. Explicit chat Ask/Block and safety checks still apply.',
    },
  ];
  const SESSION_TRANSFER_OPTIONS = [
    {
      value: 'preset',
      label: 'Follow preset',
      description:
        'Guarded and YOLO allow transfers. Other presets ask first.',
    },
    {
      value: 'allow',
      label: 'Never ask',
      description: 'Allow transfers in every preset.',
    },
    {
      value: 'ask',
      label: 'Always ask',
      description:
        'Ask before every session move, including YOLO.',
    },
  ];
  const WORKTREE_OPTIONS = [
    {
      value: 'auto',
      label: 'Auto',
      description: 'The manager chooses per task and checks for overlapping work.',
    },
    {
      value: 'always',
      label: 'On',
      description: 'Every sub-agent works in its own git worktree, merged back when it finishes.',
    },
    {
      value: 'never',
      label: 'Off',
      description: 'Sub-agents edit the chat’s folder directly; parallel sub-agents can collide.',
    },
  ];

  $effect(() => {
    if (!focusPermissions || !active) return;
    void openGroup('essentials');
  });

  let showModelAccess = $state(false);
  let showResetConfirmation = $state(false);

  // ── Manager model access ────────────────────────────────────────────────
  const MODEL_ACCESS_CATEGORIES = [
    {
      id: 'general',
      label: 'General chat & orchestration',
      notesPlaceholder:
        'e.g. State the plan for multi-step work. Keep the manager informed of real blockers.',
    },
    {
      id: 'ui',
      label: 'UI & frontend work',
      notesPlaceholder:
        'e.g. Reuse Koryphaios components and theme tokens. Check keyboard and narrow-window states.',
    },
    {
      id: 'backend',
      label: 'Backend work',
      notesPlaceholder:
        'e.g. Preserve API contracts. Add focused route tests and fail closed on missing authorization.',
    },
    {
      id: 'review',
      label: 'Review',
      notesPlaceholder:
        'e.g. Prioritize correctness, regressions, and security. Report findings with paths and severity.',
    },
    {
      id: 'test',
      label: 'Testing',
      notesPlaceholder:
        'e.g. Run focused tests first, then the relevant integration gate. Cover failure states too.',
    },
    {
      id: 'critic',
      label: 'Critic',
      notesPlaceholder:
        'e.g. Challenge unsupported claims and missing evidence. Pass only proven acceptance criteria.',
    },
  ];
  const availableModels = $derived.by(() => {
    const seen = new Set<string>();
    return providersStore.statusList
      .filter((p) => p.enabled && (p.adapterAvailable ?? p.authenticated))
      .flatMap((p) => {
        const models = p.models ?? [];
        return models.map((model) => ({
          id: `${p.name}:${model}`,
          model,
          provider: p.name,
        }));
      })
      .filter((item) => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      });
  });

  function modelsFor(category: string): string[] {
    const access = agentSettingsStore.settings.managerModelAccess ?? {};
    // Existing projects may still have the pre-worker `frontend` key.
    return access[category] ?? (category === 'ui' ? (access.frontend ?? []) : []);
  }
  /** A category with no configured allowlist is unrestricted on the backend
   *  (every model allowed). The toggles must show that truth — all on —
   *  instead of an empty allowlist that reads as "everything blocked". */
  function categoryUnrestricted(category: string): boolean {
    const access = agentSettingsStore.settings.managerModelAccess ?? {};
    if (Object.prototype.hasOwnProperty.call(access, category)) return false;
    if (category === 'ui' && Object.prototype.hasOwnProperty.call(access, 'frontend')) return false;
    return true;
  }
  function modelAllowed(category: string, modelId: string): boolean {
    return categoryUnrestricted(category) || modelsFor(category).includes(modelId);
  }
  async function setCategoryModels(category: string, next: string[]) {
    await agentSettingsStore.saveSettings({
      managerModelAccess: { ...agentSettingsStore.settings.managerModelAccess, [category]: next },
    });
  }
  async function toggleCategoryModel(category: string, model: string) {
    // First toggle in an unrestricted category materializes the full allowlist
    // minus the toggled-off model, so turning one off never accidentally
    // restricts the category to just that one model.
    const base = categoryUnrestricted(category) ? availableModels.map((m) => m.id) : modelsFor(category);
    const next = base.includes(model) ? base.filter((m) => m !== model) : [...base, model];
    await setCategoryModels(category, next);
  }
  async function setCategoryUnrestricted(category: string) {
    const access = { ...(agentSettingsStore.settings.managerModelAccess ?? {}) };
    delete access[category];
    if (category === 'ui') delete access.frontend;
    await agentSettingsStore.saveSettings({ managerModelAccess: access });
  }

  const ROLE_NOTES = ROLE_GUIDANCE_ROLES.map((id) => ({
    id, label: ROLE_GUIDANCE_LABELS[id],
    description: ({
      manager: 'Only the Manager orchestrating the chat.',
      general: 'General-purpose workers, not shared guidance for every role.',
      ui: 'UI and frontend workers.',
      backend: 'Backend workers.',
      critic: 'The Critic and critic-domain review workers; legacy Review guidance is used only until an explicit Critic note is saved.',
      review: 'Review-domain workers, also the legacy fallback for an unset Critic note.',
      test: 'Testing and verification workers.',
    })[id],
  }));
  const emptyNotesDrafts = () => Object.fromEntries(ROLE_NOTES.map((role) => [role.id, { text: '', dirty: false }])) as Record<string, { text: string; dirty: boolean }>;
  const collapsedNotesGroups = $state<Record<string, boolean>>(Object.fromEntries(ROLE_NOTES.map((role) => [role.id, true])));
  let notesDrafts = $state(emptyNotesDrafts());
  let restoredEditorDraftScope = $state<string | null>(null);
  let restoredEditorDraftNoticeScope = $state<string | null>(null);
  let editorDraftScope = $derived(projectStore.currentPath ?? 'personal');
  let managerNotesDirty = $derived(Object.values(notesDrafts).some((draft) => draft.dirty));
  let hasUnsavedEditorWork = $derived(managerNotesDirty);
  let roleOwner = $state<{ scope: string; projectRoot: string; notes: Record<string, string>; sharedLegacy: boolean } | null>(null);
  let roleLoading = $state(false);
  let roleSaving = $state<RoleGuidanceRole | null>(null);
  let roleError = $state('');
  let roleGeneration = 0;

  function persistEditorDraft(scope: string) {
    const managerNotes = Object.fromEntries(
      Object.entries(notesDrafts).filter(([, draft]) => draft.dirty).map(([groupId, draft]) => [groupId, draft.text]),
    );
    saveAgentEditorDraft(scope, {
      // Preserve the old unsaved preference draft for deliberate recovery in Memory.
      ...(loadAgentEditorDraft(scope).preferences !== undefined ? { preferences: loadAgentEditorDraft(scope).preferences } : {}),
      ...(Object.keys(managerNotes).length ? { managerNotes } : {}),
    });
  }

  async function loadRoleNotes(scope: string, projectPath: string | null) {
    const generation = ++roleGeneration;
    roleOwner = null;
    roleError = '';
    roleSaving = null;
    if (!projectPath) {
      roleLoading = false;
      return;
    }
    roleLoading = true;
    try {
      // The role endpoint uses explicit project identity in JSON/query rather
      // than mutable inherited chat headers; empty header also avoids Unicode
      // filesystem paths being converted to HTTP ByteString headers.
      const response = await apiFetch(apiUrl('/api/agent/settings/role-notes?projectRoot=' + encodeURIComponent(projectPath)), {
        headers: { 'X-Koryphaios-Project': '' },
      });
      const result = await response.json();
      if (!response.ok || !result.ok || typeof result.data?.projectRoot !== 'string' || !result.data?.notes || Array.isArray(result.data.notes) || typeof result.data.notes !== 'object') {
        throw new Error('Could not load guidance for this project.');
      }
      if (generation !== roleGeneration || editorDraftScope !== scope || projectStore.currentPath !== projectPath) return;
      roleOwner = { scope, projectRoot: result.data.projectRoot, notes: result.data.notes, sharedLegacy: result.data.sharedLegacy === true };
      for (const role of ROLE_NOTES) {
        if (!notesDrafts[role.id]?.dirty) notesDrafts[role.id] = { text: roleGuidanceSource(roleOwner.notes, role.id).text, dirty: false };
      }
    } catch {
      if (generation === roleGeneration && editorDraftScope === scope) roleError = 'Could not load role guidance for this project. No changes can be saved until it loads.';
    } finally {
      if (generation === roleGeneration && editorDraftScope === scope) roleLoading = false;
    }
  }

  // Capture draft scope before changing the selected project. Never merge
  // old-project note drafts into a new owner or save against a stale response.
  $effect(() => {
    const scope = editorDraftScope;
    const projectPath = projectStore.currentPath;
    if (!active || restoredEditorDraftScope === scope) return;
    untrack(() => {
      if (restoredEditorDraftScope !== null) {
        persistEditorDraft(restoredEditorDraftScope);
      }
      const recovered = loadAgentEditorDraft(scope);
      restoredEditorDraftScope = scope;
      notesDrafts = emptyNotesDrafts();
      let restored = false;
      if (recovered.managerNotes) {
        for (const role of ROLE_NOTES) {
          const text = recovered.managerNotes[role.id];
          if (typeof text === 'string') {
            notesDrafts[role.id] = { text, dirty: true };
            restored = true;
          }
        }
      }
      if (restored && restoredEditorDraftNoticeScope !== scope) {
        restoredEditorDraftNoticeScope = scope;
        toastStore.info('Recovered unsaved Agent settings edits on this device.');
      }
      void loadRoleNotes(scope, projectPath);
    });
  });

  $effect(() => {
    const scope = editorDraftScope;
    if (restoredEditorDraftScope !== scope) return;
    persistEditorDraft(scope);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('koryphaios:agent-settings-dirty', { detail: { dirty: hasUnsavedEditorWork } }));
    }
  });

  async function saveGroupNotes(role: RoleGuidanceRole) {
    const draft = notesDrafts[role];
    const owner = roleOwner;
    const scope = editorDraftScope;
    if (!draft?.dirty || !owner || owner.scope !== scope || roleLoading || roleSaving) return;
    const generation = roleGeneration;
    const content = draft.text;
    const expected = roleGuidanceSource(owner.notes, role).text;
    roleSaving = role;
    roleError = '';
    try {
      const response = await apiFetch(apiUrl('/api/agent/settings/role-notes'), {
        method: 'PUT',
        headers: { 'X-Koryphaios-Project': '', 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectRoot: owner.projectRoot, role, expected, content }),
      });
      const result = await response.json();
      if (generation !== roleGeneration || editorDraftScope !== scope) return;
      if (!response.ok || !result.ok || result.data?.projectRoot !== owner.projectRoot || !result.data?.notes) {
        throw new Error(response.status === 409 ? 'Guidance changed since you opened it. Reload before saving.' : 'Could not save role guidance.');
      }
      roleOwner = { scope, projectRoot: owner.projectRoot, notes: result.data.notes, sharedLegacy: result.data.sharedLegacy === true };
      if (notesDrafts[role].text === content) notesDrafts[role] = { text: content, dirty: false };
      toastStore.success('Role guidance saved');
    } catch (error) {
      if (generation === roleGeneration && editorDraftScope === scope) roleError = error instanceof Error ? error.message : 'Could not save role guidance.';
    } finally {
      if (generation === roleGeneration && editorDraftScope === scope) roleSaving = null;
    }
  }

  function toggleNotesGroup(role: RoleGuidanceRole) {
    collapsedNotesGroups[role] = !collapsedNotesGroups[role];
  }
  function hasGroupNotes(role: RoleGuidanceRole): boolean {
    return roleOwner?.scope === editorDraftScope && roleGuidanceSource(roleOwner.notes, role).text.trim().length > 0;
  }

  // Handler helpers
  async function toggleSetting(key: keyof typeof DEFAULT_AGENT_SETTINGS) {
    const current = agentSettingsStore.settings[key];
    await agentSettingsStore.saveSettings({ [key]: !current });
  }

  async function toggleSandboxFlag(
    key: 'commandWhitelist' | 'metacharacters' | 'pathConfinement' | 'network' | 'containerTools',
  ) {
    const current = agentSettingsStore.settings.sandbox ?? DEFAULT_SANDBOX_SETTINGS;
    await agentSettingsStore.saveSettings(
      { sandbox: { ...current, [key]: !current[key] } },
      { quietSuccess: true },
    );
  }

  async function setSandboxMode(mode: 'auto' | 'always' | 'off') {
    const current = agentSettingsStore.settings.sandbox ?? DEFAULT_SANDBOX_SETTINGS;
    await agentSettingsStore.saveSettings(
      { sandbox: { ...current, mode } },
      { quietSuccess: true },
    );
  }

  async function setSubAgentApproval(mode: 'manager' | 'user' | 'auto') {
    await agentSettingsStore.saveSettings({ subAgentApproval: mode }, { quietSuccess: true });
  }

  async function setSessionTransferApproval(mode: 'preset' | 'ask' | 'allow') {
    await agentSettingsStore.saveSettings(
      { sessionTransferApproval: mode },
      { quietSuccess: true },
    );
  }

  const MESSAGING_ROLES = ['manager', 'subAgents'] as const;

  const MESSAGING_TIER_LABELS: Record<MessagingTierKey, string> = {
    yolo: 'YOLO',
    guarded: 'Guarded',
    edits: 'Accept edits',
    ask: 'Ask',
    custom: 'Custom',
  };

  function messagingCell(
    tier: MessagingTierKey,
    role: 'manager' | 'subAgents',
  ): MessagingPermissionLevel {
    return messagingCellState(agentSettingsStore.settings.messagingPermissionsByTier, tier, role);
  }

  function messagingTierHasOverride(tier: MessagingTierKey): boolean {
    return messagingTierOverridden(agentSettingsStore.settings.messagingPermissionsByTier, tier);
  }

  async function setMessagingCell(
    tier: MessagingTierKey,
    role: 'manager' | 'subAgents',
    level: MessagingPermissionLevel,
  ) {
    await agentSettingsStore.saveSettings(
      {
        messagingPermissionsByTier: withMessagingCell(
          agentSettingsStore.settings.messagingPermissionsByTier,
          tier,
          role,
          level,
        ),
      },
      { quietSuccess: true },
    );
  }

  async function resetMessagingTier(tier: MessagingTierKey) {
    await agentSettingsStore.saveSettings(
      {
        messagingPermissionsByTier: withoutMessagingTier(
          agentSettingsStore.settings.messagingPermissionsByTier,
          tier,
        ),
      },
      { quietSuccess: true },
    );
  }

  // Tool catalog grouped by category for the allowlist/blocklist UI.
  // Interaction tools (ask_user, ask_manager) are excluded — they're always
  // allowed and cannot be blocked.
  const TOOL_CATALOG: { category: string; tools: { name: string; label: string }[] }[] = [
    {
      category: 'Read & search',
      tools: [
        { name: 'read_file', label: 'Read file' },
        { name: 'grep', label: 'Grep' },
        { name: 'glob', label: 'Glob' },
        { name: 'ls', label: 'List directory' },
        { name: 'diff', label: 'Diff' },
        { name: 'web_search', label: 'Web search' },
        { name: 'web_fetch', label: 'Web fetch' },
        { name: 'view_image', label: 'View image' },
        { name: 'list_media_models', label: 'Discover media models' },
        { name: 'generate_image', label: 'Generate image' },
        { name: 'generate_video', label: 'Generate video' },
        { name: 'fetch_context', label: 'Fetch context' },
        { name: 'get_resource_budget', label: 'Resource budget' },
        { name: 'get_model_pricing', label: 'Model pricing' },
        { name: 'get_usage_summary', label: 'Usage summary' },
        { name: 'load_skill_detail', label: 'Load skill detail' },
        { name: 'remind_of_skill', label: 'Remind of skill' },
      ],
    },
    {
      category: 'Notes & knowledge',
      tools: [
        { name: 'list_notes', label: 'List notes' },
        { name: 'search_notes', label: 'Search notes' },
        { name: 'read_note', label: 'Read note' },
        { name: 'recall_notes', label: 'Recall notes' },
        { name: 'render_note', label: 'Render note' },
        { name: 'get_note_backlinks', label: 'Note backlinks' },
        { name: 'get_note_graph_summary', label: 'Note graph summary' },
        { name: 'record_work_note', label: 'Record work note' },
        { name: 'create_note', label: 'Create note' },
        { name: 'update_note', label: 'Update note' },
        { name: 'link_notes', label: 'Link notes' },
        { name: 'unlink_notes', label: 'Unlink notes' },
        { name: 'delete_note', label: 'Move note to trash' },
      ],
    },
    {
      category: 'File edits',
      tools: [
        { name: 'write_file', label: 'Write file' },
        { name: 'edit_file', label: 'Edit file' },
        { name: 'batch_edit', label: 'Batch edit' },
        { name: 'patch', label: 'Patch' },
        { name: 'move_file', label: 'Move file' },
      ],
    },
    {
      category: 'Shell & execution',
      tools: [
        { name: 'bash', label: 'Bash' },
        { name: 'shell_manage', label: 'Shell manage' },
      ],
    },
    {
      category: 'Risky & destructive',
      tools: [
        { name: 'delete_file', label: 'Delete file' },
        { name: 'commit_and_create_pr', label: 'Commit & create PR' },
      ],
    },
    {
      category: 'App settings & integrations',
      tools: [
        {name:'manage_desktop_ui',label:'Desktop UI'},
        {name:'manage_settings',label:'App and project settings'},
        {name:'connect_custom_provider',label:'Connect provider'},
        {name:'manage_mcp_server',label:'Manage MCP servers'},
      ],
    },
    {
      category: 'Linked computers',
      tools: [
        { name: 'control_linked_device', label: 'Use a linked computer' },
        { name: 'transfer_session', label: 'Move a session between computers' },
      ],
    },
    {
      category: 'Goals & workflows',
      tools: [
        { name: 'create_goal', label: 'Create goal' },
        { name: 'update_goal', label: 'Update goal' },
        { name: 'edit_goal_checklist', label: 'Edit goal checks' },
        { name: 'list_workflows', label: 'List workflows' },
        { name: 'start_workflow', label: 'Start workflow' },
        { name: 'update_workflow', label: 'Update workflow' },
        { name: 'create_workflow_draft', label: 'Create workflow draft' },
        { name: 'prune_context', label: 'Prune context' },
        { name: 'manage_context', label: 'Manage context' },
      ],
    },
    {
      category: 'Checklists',
      tools: [
        { name: 'create_checklist', label: 'Create checklist' },
        { name: 'list_checklists', label: 'List checklists' },
        { name: 'read_checklist', label: 'Read checklist' },
        { name: 'add_checklist_item', label: 'Add checklist item' },
        { name: 'check_checklist_item', label: 'Check checklist item' },
        { name: 'update_checklist', label: 'Update checklist' },
        { name: 'delete_checklist', label: 'Delete checklist' },
      ],
    },
    {
      category: 'MCP diagnostics',
      tools: [
        { name: 'detect-errors', label: 'Detect errors' },
        { name: 'analyze-error', label: 'Analyze error' },
        { name: 'suggest-fixes', label: 'Suggest fixes' },
      ],
    },
  ];

  onMount(() => {
    if (agentSettingsStore.activeTab === 'preferences') agentSettingsStore.setActiveTab('settings');
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasUnsavedEditorWork) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      window.dispatchEvent(
        new CustomEvent('koryphaios:agent-settings-dirty', { detail: { dirty: false } }),
      );
    };
  });

  const PERMISSION_TIER_BASE: { value: string; label: string; description: string }[] = [
    {
      value: 'ask',
      label: 'Ask',
      description:
        'Reads run automatically. File edits and actions that change state ask for approval',
    },
    { value: 'edits', label: 'Accept edits', description: 'Apply edits. Ask for other actions' },
    {
      value: 'guarded',
      label: 'Guarded',
      description: 'All edits automatic. Ask only for risky actions',
    },
    {
      value: 'yolo',
      label: 'YOLO',
      description:
        'Skip Kory approvals for allowed computer actions; explicit blocks and native failures still apply',
    },
  ];

  let permissionModeValue = $derived(
    (agentSettingsStore.settings.permissionMode ?? 'guarded') as string,
  );

  let permissionTierOptions = $derived.by(() => {
    if (permissionModeValue === 'custom') {
      return [
        ...PERMISSION_TIER_BASE,
        { value: 'custom', label: 'Custom', description: 'Use the rules below' },
      ];
    }
    return PERMISSION_TIER_BASE;
  });

  /** Sandbox label that matches reality: YOLO runs unconfined unless the
   *  user pinned "Always" — or the workspace's delegated-agent sandbox
   *  policy is Always, which the frontend settings payload doesn't carry.
   *  The label therefore qualifies rather than overclaiming "off". */
  function effectiveSandboxLabel(settings: typeof agentSettingsStore.settings): string {
    const mode = settings.sandbox?.mode ?? 'auto';
    if (settings.permissionMode === 'yolo' && mode !== 'always')
      return 'off in YOLO by default';
    return mode;
  }

  function sectionSummary(
    id: 'permissions' | 'workflow' | 'context' | 'quality' | 'routing' | 'research',
  ): string {
    const settings = agentSettingsStore.settings;
    switch (id) {
      case 'permissions': {
        const preset =
          permissionTierOptions.find((option) => option.value === permissionModeValue)?.label ??
          'Custom';
        return `${preset} · Autonomy limits ${settings.autonomyLimitsEnabled ? 'on' : 'off'} · Sandbox ${effectiveSandboxLabel(settings)}`;
      }
      case 'workflow': {
        const execution = {
          auto: 'Auto execution',
          single: 'Single agent',
          multi: 'Multi-agent when available',
        };
        return `${execution[settings.agentExecutionMode ?? 'auto']} · ${settings.goalPlanningDepth ?? 'adaptive'} planning`;
      }
      case 'context':
        return `${(settings.autoCompactEnabled ?? true) ? `Auto-compact at ${settings.autoCompactThreshold ?? 80}%` : 'Auto-compaction off'} · Remember requests ${settings.agentCanUpdatePreferences ? 'on' : 'off'}`;
      case 'quality':
        return settings.criticGateEnabled
          ? `Critic ${resolveCriticMode(settings)} · ${settings.gateStrictness === 'advisory' ? 'Deliver with notes' : settings.gateStrictness === 'off' ? 'Quality gate off' : 'Hold delivery'} · ${settings.maxCriticIterations ?? 3} passes max`
          : 'Critic off';
      case 'routing': {
        const restricted = MODEL_ACCESS_CATEGORIES.filter(
          (category) => !categoryUnrestricted(category.id),
        ).length;
        const notes = ROLE_NOTES.filter((role) => hasGroupNotes(role.id)).length;
        const label =
          restricted === 0
            ? 'All models allowed in every category'
            : `${restricted}/${MODEL_ACCESS_CATEGORIES.length} categories restricted`;
        return `${label} · ${notes} role notes${managerNotesDirty ? ' · Unsaved notes' : ''}`;
      }
      case 'research':
        return `Local search ${settings.localWebSearch ?? 'fallback'} · Multi-source ${settings.multiSourceResearch ? 'on' : 'off'}`;
    }
  }

  function groupSummary(id: AdvancedGroup): string {
    const settings = agentSettingsStore.settings;
    switch (id) {
      case 'safety': {
        const allow = settings.bashCommandAllowlist?.length ?? 0;
        const block = settings.bashCommandBlocklist?.length ?? 0;
        return `Autonomy limits ${settings.autonomyLimitsEnabled ? 'on' : 'off'} · Sandbox ${effectiveSandboxLabel(settings)} · ${allow} allowed / ${block} blocked commands · Computer use ${computerUse.enabled ? 'on' : 'off'}`;
      }
      case 'agents': {
        const customized = Object.keys(settings.messagingPermissionsByTier ?? {}).length;
        const timing = settings.workerCompletionNotification === 'all_done'
          ? 'when all finish'
          : settings.workerCompletionNotification === 'count'
            ? `every ${settings.workerCompletionCount ?? 2} results`
            : 'after each sub-agent';
        return `Reminders ${timing} · Messaging ${customized ? `customized for ${customized} mode${customized === 1 ? '' : 's'}` : 'defaults'} · ${sectionSummary('routing')}`;
      }
      default:
        return sectionSummary(id);
    }
  }

  async function handlePermissionTierChange(value: string) {
    await agentSettingsStore.saveSettings(
      {
        permissionMode: value as 'yolo' | 'guarded' | 'edits' | 'ask' | 'custom',
      },
      { quietSuccess: true },
    );
  }

  let toolAccessTier = $state<EditableToolTier>('guarded');
  let chosenToolTier = $state(false);
  let priorActiveTier: EditableToolTier | null = null;
  let priorToolProject: string | null = null;
  $effect(() => {
    const mode = agentSettingsStore.settings.permissionMode ?? 'guarded';
    const project = projectStore.currentPath;
    // Follow the real active saved preset on initial load and preset changes,
    // until the user deliberately inspects another tier.
    if (!chosenToolTier || priorActiveTier !== mode || priorToolProject !== project) {
      toolAccessTier = mode;
      chosenToolTier = false;
    }
    priorActiveTier = mode;
    priorToolProject = project;
  });
  const toolAccessTierOptions = [
    ...PERMISSION_TIER_BASE,
    { value: 'custom', label: 'Custom', description: 'Use the saved custom rules' },
  ];

  // Per-tool agent-context policy. The transcript keeps every tool output;
  // this only decides how much of it enters the agent's context window.
  let toolContextTarget = $state<string>('bash');
  const toolContextOptions = $derived.by(() =>
    TOOL_CATALOG.flatMap((group) =>
      group.tools.map((tool) => ({ value: tool.name, label: `${tool.label} · ${tool.name}` })),
    ),
  );
  const toolContextMode = $derived.by(
    () => agentSettingsStore.settings.toolContextPolicies?.[toolContextTarget] ?? 'full',
  );
  async function setToolContextMode(mode: 'full' | 'summary' | 'hidden') {
    const next = { ...(agentSettingsStore.settings.toolContextPolicies ?? {}) };
    if (mode === 'full') delete next[toolContextTarget];
    else next[toolContextTarget] = mode;
    await agentSettingsStore.saveSettings({ toolContextPolicies: next }, { quietSuccess: true });
  }

  let openToolCategories = $state(new Set<string>());
  function toggleToolCategory(category: string) {
    const next = new Set(openToolCategories);
    if (next.has(category)) next.delete(category);
    else next.add(category);
    openToolCategories = next;
  }
  function toolCategoryCounts(tools: readonly { name: string }[], tier: EditableToolTier) {
    const counts = { allow: 0, ask: 0, block: 0, preset: 0 };
    for (const tool of tools) {
      const preview = previewToolTier(agentSettingsStore.settings, tier, tool.name);
      if (preview.effective === 'allow') counts.allow++;
      else if (preview.effective === 'deny') counts.block++;
      else if (preview.effective === 'action-specific') counts.preset++;
      else counts.ask++;
    }
    return counts;
  }
  function toolPreview(toolName: string, tier: EditableToolTier) {
    return previewToolTier(agentSettingsStore.settings, tier, toolName);
  }
  async function setToolAccessStateForTier(toolName: string, tier: EditableToolTier, choice: ToolAccessChoice) {
    await agentSettingsStore.saveToolPermission(tier, 'set', toolName, choice);
  }
</script>

{#snippet projectScope()}
  <SettingsScopeBar
    compact
    contextLabel="Scope:"
    projectLabel="Project"
    projectSelector="current"
  />
{/snippet}

<div class="agent-settings-shell flex h-full min-h-0 min-w-0 flex-col">
  <!-- Content -->
  <div class="flex-1 min-h-0 overflow-hidden">
    {#if agentSettingsStore.isLoading}
      <div class="flex items-center justify-center h-full">
        <div
          class="animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--color-accent)]"
        ></div>
      </div>
    {:else if agentSettingsStore.activeTab === 'settings' && !agentSettingsStore.settingsLoaded && agentSettingsStore.settingsError}
      <div class="flex h-full items-center justify-center p-6">
        <div
          class="max-w-md rounded-2xl border border-[var(--color-error)]/35 bg-[var(--color-surface-1)] p-5 text-center"
          role="alert"
        >
          <AlertTriangle size={24} class="mx-auto text-[var(--color-error)]" />
          <h3 class="mt-3 text-sm font-semibold text-[var(--color-text-primary)]">
            Agent settings are unavailable
          </h3>
          <p class="mt-2 text-xs leading-relaxed text-[var(--color-text-muted)]">
            {agentSettingsStore.settingsError}
          </p>
          <p class="mt-2 text-[11px] leading-relaxed text-[var(--color-text-muted)]">
            Koryphaios has not substituted defaults for the current project.
          </p>
          <button
            type="button"
            class="mt-4 rounded-xl bg-[var(--color-accent)] px-4 py-2 text-xs font-semibold text-[var(--color-on-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/70"
            onclick={() => void agentSettingsStore.loadAll()}>Retry</button
          >
        </div>
      </div>
    {:else if agentSettingsStore.activeTab === 'settings'}
      <div class="flex h-full min-h-0 flex-col overflow-hidden">
        {#if agentSettingsStore.settingsError}
          <div class="agent-gutter shrink-0">
            <div class="agent-column mt-3">
              <div
                class="flex items-start justify-between gap-3 rounded-xl border border-[var(--color-error)]/35 bg-[var(--color-error)]/10 px-4 py-3"
                role="alert"
              >
                <div>
                  <div class="text-xs font-semibold text-[var(--color-error)]">
                    Setting was not saved
                  </div>
                  <div class="mt-1 text-[11px] text-[var(--color-text-secondary)]">
                    {agentSettingsStore.settingsError} The last server-confirmed value was restored.
                  </div>
                </div>
                <button
                  type="button"
                  class="shrink-0 rounded-lg border border-[var(--color-border)] px-2.5 py-1.5 text-[11px] text-[var(--color-text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/60"
                  onclick={() => void agentSettingsStore.loadSettings()}>Reload</button
                >
              </div>
            </div>
          </div>
        {/if}
        <div class="agent-settings-content h-full min-h-0 overflow-y-auto">
          <SettingsPage
            title="Agent behavior"
            description="Workspace defaults for how Kory plans, acts, verifies and remembers."
            width="wide"
          >
            {#snippet meta()}
              <div class="agent-page-summary" aria-label="Current agent posture">
                <button
                  type="button"
                  title="Approval preset"
                  onclick={() => void openGroup('essentials')}
                  >{permissionTierOptions.find((option) => option.value === permissionModeValue)
                    ?.label ?? permissionModeValue}</button
                >
                <button
                  type="button"
                  title="Critic quality gate"
                  onclick={() => void openGroup('quality')}
                  >Critic {resolveCriticMode(agentSettingsStore.settings)}</button
                >
                <button
                  type="button"
                  title="Execution sandbox"
                  onclick={() => void openGroup('safety')}
                  >Sandbox: {effectiveSandboxLabel(agentSettingsStore.settings)}</button
                >
                <button
                  type="button"
                  title="Computer use"
                  onclick={() => void openGroup('safety', 'agent-computer-use')}
                  >Computer use</button
                >
              </div>
              {@render projectScope()}
            {/snippet}
            {#snippet actions()}
              <button
                type="button"
                class="agent-reset-action"
                onclick={() => (showResetConfirmation = true)}
              >
                <RotateCcw size={14} /> Reset agent settings
              </button>
            {/snippet}
            <section
              class="agent-essentials"
              id="agent-group-essentials"
              aria-labelledby="agent-essentials-title"
            >
              <div class="agent-block-heading">
                <h3 id="agent-essentials-title">Essentials</h3>
                <p>
                  Defaults for new chats. Set approval, Critic and worktrees per chat in the composer.
                </p>
              </div>
              <div class="agent-card">
                <SettingRow
                  label="Approval preset"
                  description="When Kory asks before acting."
                >
                  <SegmentedChoice
                    label="Approval preset"
                    value={agentSettingsStore.settings.permissionMode ?? 'guarded'}
                    options={APPROVAL_PRESET_OPTIONS}
                    onchange={(value) => handlePermissionTierChange(value)}
                  />
                  {#snippet below()}
                    {#if agentSettingsStore.settings.permissionMode === 'custom'}
                      <div class="space-y-3 rounded-xl bg-[var(--color-surface-2)] p-3">
                        <div>
                          <h5 class="text-xs font-semibold text-[var(--color-text-primary)]">
                            Custom approval rules
                          </h5>
                          <p class="mt-1 text-[11px] text-[var(--color-text-muted)]">
                            Fine-tune when Kory continues and when it pauses for you.
                          </p>
                        </div>
                        <div class="divide-y divide-[var(--color-border)]">
                          <SettingsSwitch
                            flat
                            checked={agentSettingsStore.settings.autoRunTools}
                            label="Allow routine tools"
                            description="When off, ask once before each routine tool action."
                            onchange={() => toggleSetting('autoRunTools')}
                          />
                          <SettingsSwitch
                            flat
                            checked={agentSettingsStore.settings.autoApplySafeFixes}
                            label="Apply safe file edits"
                            description="Apply low-risk file changes without a separate confirmation."
                            onchange={() => toggleSetting('autoApplySafeFixes')}
                          />
                          <SettingsSwitch
                            flat
                            checked={agentSettingsStore.settings.confirmRuleViolations}
                            label="Ask before risky overrides"
                            description="Require confirmation before an action may break workspace rules."
                            onchange={() => toggleSetting('confirmRuleViolations')}
                          />
                        </div>
                      </div>
                    {/if}
                  {/snippet}
                </SettingRow>
                <SettingRow
                  label="Execution sandbox"
                  description={agentSettingsStore.settings.permissionMode === 'yolo'
                    ? 'Choose Always to confine shell commands in YOLO.'
                    : 'Choose which agent shell commands are confined.'}
                >
                  <SegmentedChoice
                    label="Execution sandbox mode"
                    value={agentSettingsStore.settings.sandbox?.mode ?? 'auto'}
                    options={agentSettingsStore.settings.permissionMode === 'yolo'
                      ? SANDBOX_OPTIONS.map((option) =>
                          option.value === 'auto'
                            ? { ...option, description: 'The sandbox is off by default in YOLO.' }
                            : option)
                      : SANDBOX_OPTIONS}
                    onchange={(value) => setSandboxMode(value as 'auto' | 'always' | 'off')}
                  />
                </SettingRow>
                <SettingRow
                  label="Sub-agent approval"
                  description="Who approves sub-agent tool actions."
                >
                  <SegmentedChoice
                    label="Sub-agent approval"
                    value={agentSettingsStore.settings.subAgentApproval ?? 'manager'}
                    options={SUB_AGENT_APPROVAL_OPTIONS}
                    onchange={(value) => setSubAgentApproval(value as 'manager' | 'user' | 'auto')}
                  />
                  {#snippet below()}
                    {#if (agentSettingsStore.settings.subAgentApproval ?? 'manager') === 'auto'}
                      <div
                        class="flex gap-2 rounded-xl border border-[var(--color-warning)] bg-[var(--color-warning-bg)] p-3 text-[11px] text-[var(--color-warning)]"
                      >
                        <AlertTriangle size={16} class="shrink-0" />
                        <span
                          >Automatic approval removes routine worker prompts, but explicit chat Ask/Block rules and independent safeguards still apply. Workspace sandbox
                          settings still apply. Only enable this for trusted, isolated work.
                          Catastrophic commands (rm -rf /, mkfs, etc.) are still blocked by the hard
                          floor.</span
                        >
                      </div>
                    {/if}
                  {/snippet}
                </SettingRow>
                <SettingRow
                  label="Session transfers"
                  description="When Kory asks before moving a chat between linked computers."
                >
                  <SegmentedChoice
                    label="Session transfer approval"
                    value={agentSettingsStore.settings.sessionTransferApproval ?? 'preset'}
                    options={SESSION_TRANSFER_OPTIONS}
                    onchange={(value) =>
                      setSessionTransferApproval(value as 'preset' | 'ask' | 'allow')}
                  />
                </SettingRow>
                <SettingRow
                  label="Worktree for new chats"
                  description="Let sub-agents work in isolated Git worktrees."
                >
                  <SegmentedChoice
                    label="Worktree for new chats"
                    value={agentSettingsStore.settings.worktreeMode ?? 'auto'}
                    options={WORKTREE_OPTIONS}
                    onchange={(value) =>
                      agentSettingsStore.saveSettings(
                        { worktreeMode: value as 'auto' | 'always' | 'never' },
                        { quietSuccess: true },
                      )}
                  />
                </SettingRow>
                <SettingRow
                  label="Critic quality gate"
                  description="Have a second agent verify work before delivery."
                >
                  <div class="w-48">
                    <CriticModeSelect
                      compact
                      value={resolveCriticMode(agentSettingsStore.settings)}
                      onchange={(criticMode) =>
                        agentSettingsStore.saveSettings(
                          { criticMode, criticGateEnabled: criticMode !== 'off' },
                          { quietSuccess: true },
                        )}
                    />
                  </div>
                </SettingRow>
                <SettingRow
                  label="Computer use"
                  description="Let agents use windows and apps according to your grants."
                >
                  <div class="flex items-center gap-3">
                    <button
                      type="button"
                      class="agent-text-button"
                      onclick={() => void openGroup('safety', 'agent-computer-use')}
                      >Configure</button
                    >
                    <SettingsToggle
                      label="Computer use"
                      checked={computerUse.enabled}
                      disabled={agentSettingsStore.settingsSaving}
                      onchange={() => void saveComputerUse({ ...computerUse, enabled: !computerUse.enabled })}
                    />
                  </div>
                </SettingRow>
              </div>
            </section>

            <section class="agent-advanced" aria-labelledby="agent-advanced-title">
              <div class="agent-block-heading">
                <h3 id="agent-advanced-title">Advanced</h3>
                <p>
                  Fine-tune permissions, planning, quality and context.
                </p>
              </div>
              <div class="space-y-2">
                {#each ADVANCED_GROUPS as group (group.id)}
                  <SettingGroup
                    id={group.id}
                    title={group.title}
                    description={group.description}
                    summary={groupSummary(group.id)}
                    icon={group.icon}
                    expanded={expandedGroups[group.id]}
                    ontoggle={() => toggleGroup(group.id)}
                  >
                    {#if group.id === 'safety'}
                      <div class="agent-subgroup">
                        <div class="agent-subheading">Change limits</div>
                        <SettingRow
                          label="Autonomy limits"
                          description={agentSettingsStore.settings.autonomyLimitsEnabled
                            ? agentSettingsStore.settings.permissionMode === 'guarded'
                              ? 'On: risky non-edit actions past these limits ask first. Guarded still applies file edits automatically.'
                              : `On: Kory asks before an edit that touches more than ${agentSettingsStore.settings.approvalThresholdFiles} files or ${agentSettingsStore.settings.approvalThresholdLines} lines.`
                            : 'Off: the limits below are saved but not enforced. Turn this on to make Kory ask before large changes.'}
                        >
                          <SettingsToggle
                            label="Autonomy limits"
                            checked={agentSettingsStore.settings.autonomyLimitsEnabled}
                            onchange={() => toggleSetting('autonomyLimitsEnabled')}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Most files per change"
                          description="Edits touching more files than this ask first."
                        >
                          <div class="w-40">
                            <NumberStepper
                              compact
                              value={agentSettingsStore.settings.approvalThresholdFiles}
                              min={1}
                              max={50}
                              label="Maximum files changed"
                              onchange={(value) =>
                                agentSettingsStore.saveSettings(
                                  { approvalThresholdFiles: value },
                                  { quietSuccess: true },
                                )}
                            />
                          </div>
                        </SettingRow>
                        <SettingRow
                          label="Most lines per change"
                          description="Edits changing more lines than this ask first."
                        >
                          <div class="w-40">
                            <NumberStepper
                              compact
                              value={agentSettingsStore.settings.approvalThresholdLines}
                              min={10}
                              max={1000}
                              step={10}
                              label="Maximum lines changed"
                              onchange={(value) =>
                                agentSettingsStore.saveSettings(
                                  { approvalThresholdLines: value },
                                  { quietSuccess: true },
                                )}
                            />
                          </div>
                        </SettingRow>
                      </div>
                      <div class="agent-subgroup">
                        <div class="agent-subheading">Sandbox checks</div>
                        <p class="agent-subnote">
                          {(agentSettingsStore.settings.sandbox?.mode ?? 'auto') === 'off'
                            ? 'The execution sandbox is Off (see Essentials), so these checks are saved but not applied.'
                            : 'What the sandbox enforces while it is active. Turn one off to relax just that rule.'}
                        </p>
                        <SettingRow
                          label="Only known development commands"
                          description="Allow only common development tools (git, npm, bun, cargo and similar)."
                        >
                          <SettingsToggle
                            label="Only known development commands"
                            disabled={(agentSettingsStore.settings.sandbox?.mode ?? 'auto') ===
                              'off'}
                            checked={agentSettingsStore.settings.sandbox?.commandWhitelist ?? true}
                            onchange={() => toggleSandboxFlag('commandWhitelist')}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Block shell chaining"
                          description="Block pipes, command substitution and chaining. Turn off to allow commands like git add && git commit."
                        >
                          <SettingsToggle
                            label="Block shell chaining"
                            disabled={(agentSettingsStore.settings.sandbox?.mode ?? 'auto') ===
                              'off'}
                            checked={agentSettingsStore.settings.sandbox?.metacharacters ?? true}
                            onchange={() => toggleSandboxFlag('metacharacters')}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Stay inside the project"
                          description="Block commands whose working directory is outside the project folder."
                        >
                          <SettingsToggle
                            label="Stay inside the project"
                            disabled={(agentSettingsStore.settings.sandbox?.mode ?? 'auto') ===
                              'off'}
                            checked={agentSettingsStore.settings.sandbox?.pathConfinement ?? true}
                            onchange={() => toggleSandboxFlag('pathConfinement')}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Block network tools"
                          description="Block curl, wget and other network commands."
                        >
                          <SettingsToggle
                            label="Block network tools"
                            disabled={(agentSettingsStore.settings.sandbox?.mode ?? 'auto') ===
                              'off'}
                            checked={agentSettingsStore.settings.sandbox?.network ?? true}
                            onchange={() => toggleSandboxFlag('network')}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Block container tools"
                          description="Block docker, podman and similar tools."
                        >
                          <SettingsToggle
                            label="Block container tools"
                            disabled={(agentSettingsStore.settings.sandbox?.mode ?? 'auto') ===
                              'off'}
                            checked={agentSettingsStore.settings.sandbox?.containerTools ?? true}
                            onchange={() => toggleSandboxFlag('containerTools')}
                          />
                        </SettingRow>
                      </div>
                      <section>
                        <div class="agent-subheading">Shell command lists</div>
                        <p class="agent-subnote">
                          Patterns match the command name, such as <code>git*</code>.
                          Choices from the shell safety prompt also appear here.
                        </p>
                        <SettingRow label="Always allow" description="Matching commands skip the shell safety prompt.">
                          <PatternListEditor
                            label="Always-allowed shell commands"
                            tone="allow"
                            patterns={agentSettingsStore.settings.bashCommandAllowlist ?? []}
                            emptyText="No always-allowed commands."
                            onchange={(patterns) =>
                              agentSettingsStore.saveSettings(
                                { bashCommandAllowlist: patterns },
                                { quietSuccess: true },
                              )}
                          />
                        </SettingRow>
                        <SettingRow label="Always block" description="Matching commands are blocked without a prompt.">
                          <PatternListEditor
                            label="Always-blocked shell commands"
                            tone="block"
                            placeholder="e.g. rm*"
                            patterns={agentSettingsStore.settings.bashCommandBlocklist ?? []}
                            emptyText="No always-blocked commands."
                            onchange={(patterns) =>
                              agentSettingsStore.saveSettings(
                                { bashCommandBlocklist: patterns },
                                { quietSuccess: true },
                              )}
                          />
                        </SettingRow>
                      </section>
                      <section class="agent-panel space-y-4">
                        <div class="space-y-1">
                          <h4
                            class="flex items-center gap-2 text-sm font-semibold text-[var(--color-text-primary)]"
                          >
                            <Shield size={16} class="text-[var(--color-accent)]" />
                            Tool access
                          </h4>
                          <p class="text-xs text-[var(--color-text-muted)]">
                            Override the permission preset for individual tools. <strong
                              >Allow</strong
                            >
                            bypasses this local preset prompt only. Independent app, role, external-action and safety checks still apply.
                            <strong>Block</strong> denies the tool. <strong>Ask</strong> adds a local prompt even in YOLO.
                            <strong>Preset</strong> uses the current tier's default for that action.
                          </p>
                        </div>

                        <div class="agent-inline-setting">
                          <span class="text-xs text-[var(--color-text-secondary)]">Preset to customize</span>
                          <div class="w-48 max-w-full">
                            <KorySelect
                              compact
                              value={toolAccessTier}
                              options={toolAccessTierOptions}
                              label="Permission tier to customize"
                              onchange={(value) => { toolAccessTier = value as EditableToolTier; chosenToolTier = true; }}
                            />
                          </div>
                        </div>

                        <p class="text-xs text-[var(--color-text-muted)]">
                          Active preset: {APPROVAL_PRESET_OPTIONS.find(option => option.value === permissionModeValue)?.label ?? permissionModeValue}.
                          {#if toolAccessTier !== permissionModeValue} Editing a different preset does not activate it.{/if}
                          {#if agentSettingsStore.settings.toolPermissionOwner?.inherited} Tool defaults are inherited from {agentSettingsStore.settings.toolPermissionOwner.name}; edits apply to that settings owner. {/if}
                        </p>
                        <div class="space-y-3">
                          {#each TOOL_CATALOG as group (group.category)}
                            {@const counts = toolCategoryCounts(group.tools, toolAccessTier)}
                            {@const open = openToolCategories.has(group.category)}
                            <div
                              class="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-2)]"
                            >
                              <button
                                type="button"
                                class="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left hover:bg-[var(--color-surface-3)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-accent)]/60"
                                aria-expanded={open}
                                onclick={() => toggleToolCategory(group.category)}
                              >
                                <span
                                  class="text-[10px] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]"
                                  >{group.category}</span
                                >
                                <span
                                  class="flex items-center gap-2 text-[11px] text-[var(--color-text-muted)]"
                                >
                                  <span
                                    >{group.tools.length} tools · {counts.allow} allow · {counts.ask}
                                    ask{counts.preset ? ` · ${counts.preset} preset` : ''}{counts.block ? ` · ${counts.block} blocked` : ''}</span
                                  >
                                  <ChevronRight
                                    size={13}
                                    class="transition-transform {open ? 'rotate-90' : ''}"
                                  />
                                </span>
                              </button>
                              {#if open}
                                {#if group.category === 'App settings & integrations'}
                                  <p class="px-4 pb-2 text-xs text-[var(--color-text-muted)]">
                                    Preview describes local approval, not an OS or provider permission. Mixed actions still evaluate their exact input, app grants, and independent safeguards. YOLO does not override explicit Ask or Blocks or independent safety checks.
                                  </p>
                                {/if}
                                <div class="divide-y divide-[var(--color-border)] px-3 pb-3">
                                  {#each group.tools as tool (tool.name)}
                                    {@const preview = toolPreview(tool.name, toolAccessTier)}
                                    {@const state = preview.choice}
                                    <div
                                      class="agent-inline-setting px-2 py-1.5"
                                    >
                                      <div class="min-w-0">
                                        <span class="text-xs text-[var(--color-text-primary)]">{tool.label}</span>
                                        <span class="block text-[10px] text-[var(--color-text-muted)]" title={preview.reason}>Host: {preview.effective === 'deny' ? 'Block' : preview.effective === 'action-specific' ? 'Action-specific' : preview.effective === 'allow' ? 'Allow' : 'Ask'}{preview.inheritedOverride ? ' · legacy override' : ''}</span>
                                      </div>
                                      <div
                                        class="agent-option-track"
                                      >
                                        {#each ['preset','allow','ask','block'] as opt (opt)}
                                          {@const isActive = state === opt}
                                          <button
                                            type="button"
                                            onclick={() =>
                                              setToolAccessStateForTier(
                                                tool.name,
                                                toolAccessTier,
                                                opt as ToolAccessChoice,
                                              )}
                                            disabled={agentSettingsStore.settingsSaving || !agentSettingsStore.toolPermissionReady || preview.essential}
                                            aria-label={tool.label + ': ' + (opt === 'preset' ? 'Preset' : opt === 'allow' ? 'Allow' : opt === 'block' ? 'Block' : 'Ask')}
                                            aria-pressed={isActive}
                                            class="rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 {isActive
                                              ? opt === 'allow'
                                                ? 'bg-[var(--color-success-bg)] text-[var(--color-success)]'
                                                : opt === 'block'
                                                  ? 'bg-[var(--color-error-bg)] text-[var(--color-error)]'
                                                  : 'bg-[var(--color-surface-1)] text-[var(--color-text-primary)]'
                                              : 'text-[var(--color-text-muted)] hover:bg-[var(--color-surface-1)]/60 hover:text-[var(--color-text-secondary)]'}"
                                          >
                                            {opt === 'preset' ? 'Preset' : opt === 'allow'
                                              ? 'Allow'
                                              : opt === 'block'
                                                ? 'Block'
                                                : 'Ask'}
                                          </button>
                                        {/each}
                                      </div>
                                    </div>
                                  {/each}
                                </div>
                              {/if}
                            </div>
                          {/each}
                        </div>

                        {#if agentSettingsStore.settings.toolPermissionsByTier?.[toolAccessTier] !== undefined}
                          <div
                            class="agent-inline-setting border-t border-[var(--color-border)] pt-3"
                          >
                            <span class="text-[11px] text-[var(--color-text-muted)]">
                              {(agentSettingsStore.settings as any).toolPermissionsByTier?.[
                                toolAccessTier
                              ]?.allow.length ?? 0} allowed · {(agentSettingsStore.settings as any)
                                .toolPermissionsByTier?.[toolAccessTier]?.ask?.length ?? 0} ask · {(
                                agentSettingsStore.settings as any
                              ).toolPermissionsByTier?.[toolAccessTier]?.block.length ?? 0} blocked in
                              {toolAccessTier}
                            </span>
                            <button
                              type="button"
                              class="text-[11px] text-[var(--color-text-muted)] underline hover:text-[var(--color-text-secondary)]"
                              disabled={agentSettingsStore.settingsSaving || !agentSettingsStore.toolPermissionReady}
                              onclick={() => void agentSettingsStore.saveToolPermission(toolAccessTier, 'reset')}
                            >
                              Restore inherited {toolAccessTier} rules
                            </button>
                          </div>
                        {/if}
                      </section>
                      <div id="agent-computer-use" class="agent-panel">
                        {#key editorDraftScope}
                          <ComputerUseSettings
                            settings={computerUse}
                            activeTier={agentSettingsStore.settings.permissionMode}
                            bind:expanded={computerUseExpanded}
                            saving={agentSettingsStore.settingsSaving}
                            onstopped={() => agentSettingsStore.loadSettings()}
                            onchange={saveComputerUse}
                          />
                        {/key}
                      </div>
                    {:else if group.id === 'agents'}
                      <div class="agent-subgroup">
                        <div class="agent-subheading">Background sub-agents</div>
                        <SettingRow
                          label="Completion reminders"
                          description="Set when the coordinator receives background sub-agent results. Each task can override this."
                        >
                          <div class="w-64">
                            <KorySelect
                              compact
                              label="Completion reminders"
                              value={agentSettingsStore.settings.workerCompletionNotification ?? 'per_agent'}
                              options={[
                                { value: 'per_agent', label: 'After each sub-agent' },
                                { value: 'count', label: 'After a set number' },
                                { value: 'all_done', label: 'When all finish' },
                              ]}
                              onchange={(value) =>
                                agentSettingsStore.saveSettings(
                                  { workerCompletionNotification: value as 'per_agent' | 'count' | 'all_done' },
                                  { quietSuccess: true },
                                )}
                            />
                          </div>
                        </SettingRow>
                        {#if agentSettingsStore.settings.workerCompletionNotification === 'count'}
                          <SettingRow
                            label="Results per reminder"
                            description="Any remaining results arrive when the last sub-agent finishes."
                          >
                            <div class="w-40">
                              <NumberStepper
                                compact
                                label="Results per reminder"
                                value={agentSettingsStore.settings.workerCompletionCount ?? 2}
                                min={1}
                                max={50}
                                onchange={(value) =>
                                  agentSettingsStore.saveSettings(
                                    { workerCompletionCount: value },
                                    { quietSuccess: true },
                                  )}
                              />
                            </div>
                          </SettingRow>
                        {/if}
                      </div>
                      <section class="agent-panel space-y-3">
                        <div class="space-y-1">
                          <h4
                            class="flex items-center gap-2 text-sm font-semibold text-[var(--color-text-primary)]"
                          >
                            <Shield size={16} class="text-[var(--color-accent)]" />
                            Inter-agent messaging
                          </h4>
                          <p class="text-xs text-[var(--color-text-muted)]">
                            Choose who may message other chats. Ask holds messages for approval. Agents can always read other chats and message within their own chat.
                          </p>
                        </div>

                        <div class="agent-message-table">
                          <div class="agent-message-row agent-message-header">
                            <span></span>
                            <span>Managers</span>
                            <span>Sub-agents</span>
                          </div>
                          {#each MESSAGING_TIERS as tier (tier)}
                            <div class="agent-message-row">
                              <span class="agent-message-tier">{MESSAGING_TIER_LABELS[tier]}</span>
                              {#each MESSAGING_ROLES as msgRole (msgRole)}
                                {@const overridden =
                                  agentSettingsStore.settings.messagingPermissionsByTier?.[tier]?.[
                                    msgRole
                                  ] !== undefined}
                                <div
                                  class="rounded-lg {overridden ? 'ring-1 ring-[var(--color-accent)]/50' : ''}"
                                >
                                  <KorySelect
                                    compact
                                    label={`${MESSAGING_TIER_LABELS[tier]} · ${msgRole === 'manager' ? 'Managers' : 'Sub-agents'}`}
                                    disabled={agentSettingsStore.settingsSaving}
                                    value={messagingCell(tier, msgRole)}
                                    options={[
                                      { value: 'allow', label: 'Allow' },
                                      { value: 'ask', label: 'Ask' },
                                      { value: 'block', label: 'Block' },
                                    ]}
                                    onchange={(value) => setMessagingCell(tier, msgRole, value as MessagingPermissionLevel)}
                                  />
                                </div>
                              {/each}
                              {#if messagingTierHasOverride(tier)}
                                <button
                                  type="button"
                                  disabled={agentSettingsStore.settingsSaving}
                                  onclick={() => resetMessagingTier(tier)}
                                  aria-label={`Reset ${MESSAGING_TIER_LABELS[tier]} messaging rules`}
                                  class="agent-text-button"
                                  >Reset</button
                                >
                              {/if}
                            </div>
                          {/each}
                        </div>
                        <p class="text-[11px] text-[var(--color-text-muted)]">
                          Outlined controls override the preset. Reset restores both defaults.
                        </p>
                      </section>
                      <section class="agent-panel">
                        <div class="routing-explainer">
                          <div class="routing-explainer-title">How Kory chooses a sub-agent</div>
                          <ol>
                            <li>The manager classifies the task into a work category.</li>
                            <li>
                              It considers only the provider:model identities enabled for that
                              category below.
                            </li>
                            <li>
                              It prefers a qualified model on a different provider from the manager,
                              then ranks the remaining candidates for the task.
                            </li>
                          </ol>
                          <p>
                            If no independent candidate is available, Kory reuses the manager model
                            and tells you which provider and model it used. An explicit model
                            selected in the composer still controls the manager itself.
                          </p>
                        </div>
                        <div class="agent-inner-row">
                          <SettingRow
                            id="restrict-delegation-to-pools"
                            label="Keep delegation inside these pools"
                            description={agentSettingsStore.settings.restrictDelegationToPools
                              ? 'On: a sub-agent only runs on a model enabled for its category below, even when the manager names a specific model. A named model outside the pool is refused.'
                              : 'Off (default): the manager may name any connected model for a sub-agent, for example to compare several models on one task. Without a named model it still picks from the pool below.'}
                          >
                            <SettingsToggle
                              label="Keep delegation inside these pools"
                              checked={agentSettingsStore.settings.restrictDelegationToPools ===
                                true}
                              onchange={() => toggleSetting('restrictDelegationToPools')}
                            />
                          </SettingRow>
                        </div>
                        <button
                          type="button"
                          class="flex w-full items-start justify-between gap-4 text-left"
                          aria-expanded={showModelAccess}
                          onclick={() => (showModelAccess = !showModelAccess)}
                        >
                          <span>
                            <span
                              class="block text-sm font-semibold text-[var(--color-text-primary)]"
                              >Routing access</span
                            >
                            <span class="mt-1 block text-xs text-[var(--color-text-muted)]"
                              >Choose the provider:model identities available to Kory for each
                              category. Your explicit composer choice still controls the manager.</span
                            >
                          </span>
                          <ChevronRight
                            size={16}
                            class="shrink-0 text-[var(--color-text-muted)] transition-transform {showModelAccess
                              ? 'rotate-90'
                              : ''}"
                          />
                        </button>
                        {#if showModelAccess}
                          <div class="mt-4 space-y-5">
                            {#each MODEL_ACCESS_CATEGORIES as cat (cat.id)}
                              <div
                                class="agent-subpanel rounded-xl p-4"
                                style="background: var(--color-surface-0); border: 1px solid var(--color-border);"
                              >
                                <span class="mb-3 flex items-center justify-between gap-3">
                                  <span class="block text-xs font-medium text-[var(--color-text-secondary)]">{cat.label}{categoryUnrestricted(cat.id) ? ' — all models allowed' : ''}</span>
                                  {#if !categoryUnrestricted(cat.id)}
                                    <button type="button" class="text-[11px] font-medium" style="color: var(--color-accent)"
                                      onclick={() => void setCategoryUnrestricted(cat.id)}
                                      title="Clear this category's allowlist so every model is allowed again">
                                      Allow all
                                    </button>
                                  {/if}
                                </span>
                                {#if availableModels.length === 0}
                                  <span class="text-[11px] text-[var(--color-text-muted)] italic"
                                    >No enabled models available</span
                                  >
                                {:else}
                                  <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                                    {#each availableModels as m (m.id)}
                                      {@const checked = modelAllowed(cat.id, m.id)}
                                      <div
                                        class="flex min-w-0 items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-xs transition-colors"
                                        style="background: {checked
                                          ? 'color-mix(in srgb, var(--color-accent) 9%, var(--color-surface-2))'
                                          : 'var(--color-surface-2)'}; border: 1px solid {checked
                                          ? 'color-mix(in srgb, var(--color-accent) 38%, var(--color-border))'
                                          : 'var(--color-border)'};"
                                      >
                                        <span
                                          class="min-w-0 truncate text-[var(--color-text-primary)]"
                                        >
                                          <span class="block truncate font-mono"
                                            >{formatModelDisplayName(m.model, {
                                              provider: m.provider,
                                            })}</span
                                          >
                                          <span
                                            class="mt-0.5 block truncate text-[11px] text-[var(--color-text-muted)]"
                                            >{m.provider}</span
                                          >
                                        </span>
                                        <SettingsToggle
                                          {checked}
                                          label={`Allow ${m.provider}:${formatModelDisplayName(m.model, { provider: m.provider })} for ${cat.label}`}
                                          onchange={() => void toggleCategoryModel(cat.id, m.id)}
                                        />
                                      </div>
                                    {/each}
                                  </div>
                                {/if}
                              </div>
                            {/each}
                          </div>
                        {/if}
                        <section class="mt-6 border-t border-[var(--color-border)] pt-6" aria-label="Role guidance">
                          <div class="flex items-center gap-2">
                            <StickyNote size={16} style="color: var(--color-accent);" />
                            <h4 class="text-sm font-semibold text-[var(--color-text-primary)]">
                              Role guidance
                            </h4>
                          </div>
                          <p class="mt-1 text-xs text-[var(--color-text-muted)]">
                            Project-scoped standing guidance goes only to the matching role. General is a general-purpose worker, not a shared note. Expand a role to edit it.
                          </p>
                          {#if roleOwner?.scope === editorDraftScope && roleOwner.sharedLegacy}
                            <p class="mt-2 text-xs text-[var(--color-text-muted)]">Existing workspace guidance is inherited. New edits override only this project.</p>
                          {/if}
                          {#if !projectStore.currentPath}<p role="status" class="mt-2 text-xs">Open a project to edit its role guidance.</p>
                          {:else if roleLoading}<p role="status" class="mt-2 text-xs">Loading project role guidance…</p>{/if}
                          {#if roleError}<p role="alert" class="mt-2 text-xs text-[var(--color-error)]">{roleError}
                            <button type="button" onclick={() => void loadRoleNotes(editorDraftScope, projectStore.currentPath)}>Reload guidance</button>
                          </p>{/if}
                          <div class="mt-4 space-y-2">
                            {#each ROLE_NOTES as cat (cat.id)}
                              {@const collapsed = collapsedNotesGroups[cat.id] ?? true}
                              {@const draft = notesDrafts[cat.id] ?? { text: '', dirty: false }}
                              <div
                                class="agent-subpanel rounded-xl overflow-hidden"
                                style="background: var(--color-surface-0); border: 1px solid var(--color-border);"
                              >
                                <button
                                  type="button"
                                  class="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--color-surface-1)]"
                                  onclick={() => toggleNotesGroup(cat.id)}
                                >
                                  <span class="text-xs font-medium text-[var(--color-text-primary)]"
                                    >{cat.label}</span
                                  >
                                  <div class="flex items-center gap-2">
                                    {#if draft.dirty}
                                      <span
                                        class="rounded-full px-2 py-0.5 text-[11px] font-medium"
                                        style="background: var(--color-accent); color: var(--color-on-accent);"
                                        >unsaved</span
                                      >
                                    {/if}
                                    {#if hasGroupNotes(cat.id)}
                                      <span
                                        class="rounded-full px-2 py-0.5 text-[11px]"
                                        style="background: var(--color-success); color: var(--color-on-success);"
                                        >has notes</span
                                      >
                                    {/if}
                                    <ChevronRight
                                      size={14}
                                      class="text-[var(--color-text-muted)] transition-transform {collapsed
                                        ? ''
                                        : 'rotate-90'}"
                                    />
                                  </div>
                                </button>
                                {#if !collapsed}
                                  <div class="border-t border-[var(--color-border)] px-4 py-3">
                                    <p class="mb-2 text-xs text-[var(--color-text-muted)]">{cat.description}</p>
                                    {#if roleOwner && roleGuidanceSource(roleOwner.notes, cat.id).inherited}
                                      <p class="mb-2 text-xs text-[var(--color-text-muted)]">Using legacy {roleGuidanceSource(roleOwner.notes, cat.id).key} guidance. Saving an explicit note, including a blank, leaves the legacy note unchanged.</p>
                                    {/if}
                                    <textarea
                                      class="w-full min-h-[100px] rounded-lg p-3 text-xs font-mono resize-y focus:outline-none"
                                      style="background: var(--color-surface-2); color: var(--color-text-primary); border: 1px solid var(--color-border);"
                                      aria-label={cat.label + " guidance"}
                                      placeholder={cat.description}
                                      disabled={!roleOwner || roleOwner.scope !== editorDraftScope || roleLoading}
                                      value={draft.text}
                                      oninput={(e) => {
                                        notesDrafts[cat.id] = {
                                          text: e.currentTarget.value,
                                          dirty: true,
                                        };
                                      }}
                                    ></textarea>
                                    <div class="mt-2 flex justify-end">
                                      <button
                                        type="button"
                                        class="rounded-lg px-3 py-1.5 text-xs font-medium transition-colors"
                                        style="background: {draft.dirty
                                          ? 'var(--color-accent)'
                                          : 'var(--color-surface-3)'}; color: {draft.dirty
                                          ? 'var(--color-surface-0)'
                                          : 'var(--color-text-muted)'};"
                                        aria-label={"Save " + cat.label + " guidance"}
                                        disabled={!draft.dirty || !roleOwner || roleOwner.scope !== editorDraftScope || roleLoading || !!roleSaving}
                                        onclick={() => void saveGroupNotes(cat.id)}
                                      >
                                        {roleSaving === cat.id ? 'Saving…' : draft.dirty ? 'Save' : 'Saved'}
                                      </button>
                                    </div>
                                  </div>
                                {/if}
                              </div>
                            {/each}
                          </div>
                        </section>
                      </section>
                      <FallbackChainSettings />
                    {:else if group.id === 'workflow'}
                      <div class="agent-subgroup">
                        <SettingRow
                          label="Clarifying questions"
                          description="When Kory asks follow-up questions before working."
                        >
                          <SegmentedChoice
                            label="Clarifying questions"
                            value={agentSettingsStore.settings.intentInterview ?? 'adaptive'}
                            options={[
                              {
                                value: 'off',
                                label: 'Off',
                                description: 'Start right away, no follow-up questions.',
                              },
                              {
                                value: 'adaptive',
                                label: 'Adaptive',
                                description:
                                  'Ask a few targeted questions when the task is vague or complex.',
                              },
                              {
                                value: 'deep',
                                label: 'Deep',
                                description: 'Talk the request through fully before acting.',
                              },
                            ]}
                            onchange={(value) =>
                              agentSettingsStore.saveSettings(
                                { intentInterview: value as 'off' | 'adaptive' | 'deep' },
                                { quietSuccess: true },
                              )}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Single or multi-agent"
                          description="Choose solo or delegated work. Override per chat with Agent Mode."
                        >
                          <SegmentedChoice
                            label="Execution strategy"
                            value={agentSettingsStore.settings.agentExecutionMode ?? 'auto'}
                            options={[
                              {
                                value: 'auto',
                                label: 'Auto',
                                description: 'Kory decides per task whether sub-agents help.',
                              },
                              {
                                value: 'single',
                                label: 'Single agent',
                                description: 'One agent does the whole task; no sub-agents.',
                              },
                              {
                                value: 'multi',
                                label: 'Multi-agent',
                                description: 'Use parallel sub-agents whenever the task allows it.',
                              },
                            ]}
                            onchange={(value) =>
                              agentSettingsStore.saveSettings(
                                { agentExecutionMode: value as 'auto' | 'single' | 'multi' },
                                { quietSuccess: true },
                              )}
                          />
                        </SettingRow>
                      </div>
                      <div class="agent-subgroup">
                        <div class="agent-subheading">Goals</div>
                        <SettingRow
                          label="Goal planning"
                          description="How much of a checklist Kory builds before acting."
                        >
                          <SegmentedChoice
                            label="Goal planning"
                            value={agentSettingsStore.settings.goalPlanningDepth ?? 'adaptive'}
                            options={[
                              {
                                value: 'minimal',
                                label: 'Minimal',
                                description: 'Plan only large or complex tasks.',
                              },
                              {
                                value: 'adaptive',
                                label: 'Adaptive',
                                description: 'Plan as much as the task size and uncertainty need.',
                              },
                              {
                                value: 'structured',
                                label: 'Structured',
                                description: 'Always write a step-by-step plan before starting.',
                              },
                            ]}
                            onchange={(value) =>
                              agentSettingsStore.saveSettings(
                                {
                                  goalPlanningDepth: value as 'minimal' | 'adaptive' | 'structured',
                                },
                                { quietSuccess: true },
                              )}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Start goals automatically"
                          description="Start new goals with the composer’s model. Turn off to start goals manually."
                        >
                          <SettingsToggle
                            label="Start goals automatically"
                            checked={agentSettingsStore.settings.automaticGoalDriving ?? true}
                            onchange={() => toggleSetting('automaticGoalDriving')}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Show Goal Mode in the composer"
                          description="Keep goal quick controls and goal details in the bubble above the chat."
                        >
                          <SettingsToggle
                            label="Show Goal Mode in the composer"
                            checked={goalDisplayStore.composer}
                            onchange={() =>
                              goalDisplayStore.update({ composer: !goalDisplayStore.composer })}
                          />
                        </SettingRow>
                      </div>
                      <div class="agent-subgroup">
                        <div class="agent-subheading">Skills</div>
                        <SettingRow
                          label="Skill learning"
                          description="Let Kory turn lessons from chats into reusable skills."
                        >
                          <SegmentedChoice
                            label="Skill learning"
                            value={agentSettingsStore.settings.skillLearningMode ??
                              'propose-then-verify'}
                            options={[
                              {
                                value: 'human-only',
                                label: 'Only me',
                                description:
                                  'Never create or install a skill without your explicit approval.',
                              },
                              {
                                value: 'propose-then-verify',
                                label: 'Propose',
                                description:
                                  'Suggest new skills and wait for your approval before installing.',
                              },
                              {
                                value: 'automatic',
                                label: 'Automatic',
                                description:
                                  'Create skills automatically; you can undo or remove them later.',
                              },
                            ]}
                            onchange={(value) =>
                              agentSettingsStore.saveSettings(
                                {
                                  skillLearningMode: value as
                                    'human-only' | 'propose-then-verify' | 'automatic',
                                },
                                { quietSuccess: true },
                              )}
                          />
                        </SettingRow>
                      </div>
                    {:else if group.id === 'quality'}
                      <div class="agent-subgroup">
                        {#if !agentSettingsStore.settings.criticGateEnabled}
                          <p class="agent-subnote pt-3">
                            The Critic is Off (see Essentials), so these settings are saved but not
                            used.
                          </p>
                        {/if}
                        <SettingRow
                          label="When the Critic finds a problem"
                          description="What Kory does with a result the Critic could not verify."
                        >
                          <SegmentedChoice
                            label="When Critic finds an issue"
                            disabled={!agentSettingsStore.settings.criticGateEnabled}
                            value={agentSettingsStore.settings.gateStrictness ?? 'strict'}
                            options={[
                              {
                                value: 'strict',
                                label: 'Hold & fix',
                                description:
                                  'Hold delivery and repair the work until the Critic passes it.',
                              },
                              {
                                value: 'advisory',
                                label: 'Deliver with notes',
                                description: 'Deliver anyway, with the Critic’s findings attached.',
                              },
                              {
                                value: 'off',
                                label: 'Mark unverified',
                                description:
                                  'Deliver without holding; the work is marked unverified.',
                              },
                            ]}
                            onchange={(value) =>
                              agentSettingsStore.saveSettings(
                                { gateStrictness: value as 'strict' | 'advisory' | 'off' },
                                { quietSuccess: true },
                              )}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Maximum Critic passes"
                          description="Total reviews, including the initial review. Three passes allow up to two repair attempts. Advisory or unavailable reviews may stop sooner."
                        >
                          <div class="w-40">
                            <NumberStepper
                              compact
                              value={agentSettingsStore.settings.maxCriticIterations ?? 3}
                              min={1}
                              max={10}
                              label="Maximum Critic passes"
                              disabled={!agentSettingsStore.settings.criticGateEnabled}
                              onchange={(value) =>
                                agentSettingsStore.saveSettings(
                                  { maxCriticIterations: value },
                                  { quietSuccess: true },
                                )}
                            />
                          </div>
                        </SettingRow>
                      </div>
                    {:else if group.id === 'context'}
                      <div class="agent-subgroup">
                        <div class="agent-subheading">Prompt cache</div>
                        <SettingRow
                          label="Cache keepalive"
                          description="Keep the provider’s prompt cache warm between turns. Economic refreshes when the savings can cover the cost."
                        >
                          <div class="w-64">
                            <KorySelect
                              compact
                              label="Cache keepalive"
                              value={agentSettingsStore.settings.promptCacheKeepaliveMode ??
                                'economic'}
                              options={[
                                { value: 'economic', label: 'Economic' },
                                { value: 'always', label: 'Always' },
                                { value: 'off', label: 'Off' },
                              ]}
                              onchange={(value) =>
                                agentSettingsStore.saveSettings(
                                  {
                                    promptCacheKeepaliveMode: value as
                                      'economic' | 'always' | 'off',
                                  },
                                  { quietSuccess: true },
                                )}
                            />
                          </div>
                        </SettingRow>
                        <SettingRow
                          label="Warm the cache while you type"
                          description="Prepare the prompt cache before the first reply. This may add a billable cache write."
                        >
                          <SettingsToggle
                            label="Warm the cache while you type"
                            checked={agentSettingsStore.settings.promptCacheColdPrewarmEnabled ??
                              false}
                            onchange={() => toggleSetting('promptCacheColdPrewarmEnabled')}
                          />
                        </SettingRow>
                      </div>

                      <div class="agent-subgroup">
                        <div class="agent-subheading">Tool output</div>
                        <SettingRow
                          label="Collapse old tool output"
                          description="Shorten older output in agent context. The full result stays in the transcript."
                        >
                          <SettingsToggle
                            label="Collapse old tool output"
                            checked={agentSettingsStore.settings.contextPruningEnabled ?? true}
                            onchange={() => toggleSetting('contextPruningEnabled')}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Recent turns kept in full"
                          description="Tool output from this many of the latest turns is never collapsed."
                        >
                          <div class="w-40">
                            <NumberStepper
                              compact
                              value={agentSettingsStore.settings.contextKeepRecentTurns ?? 8}
                              min={1}
                              max={10}
                              label="Recent turns kept full"
                              onchange={(value) =>
                                agentSettingsStore.saveSettings(
                                  { contextKeepRecentTurns: value },
                                  { quietSuccess: true },
                                )}
                            />
                          </div>
                        </SettingRow>
                        <SettingRow
                          label="Smallest output worth collapsing"
                          description="Outputs shorter than this many characters always stay in context."
                        >
                          <div class="w-40">
                            <NumberStepper
                              compact
                              value={agentSettingsStore.settings.contextPruneMinChars ?? 2000}
                              min={100}
                              max={10000}
                              step={100}
                              label="Minimum output size to collapse"
                              onchange={(value) =>
                                agentSettingsStore.saveSettings(
                                  { contextPruneMinChars: value },
                                  { quietSuccess: true },
                                )}
                            />
                          </div>
                        </SettingRow>
                        <SettingRow
                          label="What the agent sees from each tool"
                          description="Set what each tool contributes to agent context. The transcript keeps full results."
                          stacked
                        >
                          <div class="agent-tool-context">
                            <KorySelect
                              compact
                              label="Tool"
                              value={toolContextTarget}
                              options={toolContextOptions}
                              onchange={(value) => (toolContextTarget = value)}
                            />
                            <KorySelect
                              compact
                              label="Agent sees"
                              value={toolContextMode}
                              options={[
                                {
                                  value: 'full',
                                  label: 'Full output',
                                  description:
                                    'The bounded result enters the agent context (subject to auto-collapse).',
                                },
                                {
                                  value: 'summary',
                                  label: 'Summary only',
                                  description:
                                    'A model compresses the result before the agent sees it. Full text stays in the transcript.',
                                },
                                {
                                  value: 'hidden',
                                  label: 'Name, time and size only',
                                  description:
                                    'The agent sees that the tool ran and when, never the output, unless it fetches it.',
                                },
                              ]}
                              onchange={(value) =>
                                setToolContextMode(value as 'full' | 'summary' | 'hidden')}
                            />
                          </div>
                        </SettingRow>
                      </div>

                      <div class="agent-subgroup">
                        <div class="agent-subheading">Compaction</div>
                        <SettingRow
                          label="Automatic compaction"
                          description="Summarize older history as the context window fills. The original history stays recoverable."
                        >
                          <SettingsToggle
                            label="Automatic compaction"
                            checked={agentSettingsStore.settings.autoCompactEnabled ?? true}
                            onchange={() => toggleSetting('autoCompactEnabled')}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Compaction trigger"
                          description="80% is the recommended default. Cached standing context can delay the soft trigger by up to 10 points; model window and reply headroom can force earlier compaction."
                        >
                          <div class="w-40">
                            <NumberStepper
                              compact
                              value={agentSettingsStore.settings.autoCompactThreshold ?? 80}
                              min={10}
                              max={99}
                              unit="%"
                              label="Context window percentage that triggers compaction"
                              disabled={!(agentSettingsStore.settings.autoCompactEnabled ?? true)}
                              onchange={(value) =>
                                agentSettingsStore.saveSettings(
                                  { autoCompactThreshold: value },
                                  { quietSuccess: true },
                                )}
                            />
                          </div>
                        </SettingRow>
                      </div>

                      <div class="agent-subgroup">
                        <div class="agent-subheading">Skills in context</div>
                        <SettingRow
                          label="Limit skill context"
                          description="Cap skill instructions per turn. Kory shortens guidance to fit."
                        >
                          <div class="flex items-center gap-3">
                            <div class="w-44 min-w-0">
                              <NumberStepper
                                compact
                                value={agentSettingsStore.settings.skillContextBudget ?? 30000}
                                min={4000}
                                max={400000}
                                step={1000}
                                unit="chars"
                                label="Maximum injected skill characters per turn"
                                disabled={(agentSettingsStore.settings.skillContextBudget ??
                                  null) === null}
                                onchange={(value) =>
                                  agentSettingsStore.saveSettings(
                                    { skillContextBudget: value },
                                    { quietSuccess: true },
                                  )}
                              />
                            </div>
                            <SettingsToggle
                              label="Limit skill context"
                              checked={(agentSettingsStore.settings.skillContextBudget ?? null) !==
                                null}
                              onchange={() => {
                                void agentSettingsStore.saveSettings(
                                  {
                                    skillContextBudget:
                                      (agentSettingsStore.settings.skillContextBudget ?? null) !==
                                      null
                                        ? null
                                        : 30000,
                                  },
                                  { quietSuccess: true },
                                );
                              }}
                            />
                          </div>
                        </SettingRow>
                      </div>

                      <div class="agent-subgroup">
                        <div class="agent-subheading">Visibility & files</div>
                        <SettingRow
                          label="Context awareness"
                          description="Show agents their context usage so they can decide when to compact."
                        >
                          <SettingsToggle
                            label="Context awareness"
                            checked={agentSettingsStore.settings.contextSelfAwareness ?? true}
                            onchange={() => toggleSetting('contextSelfAwareness')}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Expand reasoning by default"
                          description="Show the agent's reasoning open in the chat. Each block can still be collapsed."
                        >
                          <SettingsToggle
                            label="Expand reasoning by default"
                            checked={agentSettingsStore.settings.reasoningExpandedByDefault ??
                              false}
                            onchange={() => toggleSetting('reasoningExpandedByDefault')}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Files outside your home folder"
                          description="Let chat image previews and file viewers open files on external drives and mounts."
                        >
                          <SettingsToggle
                            label="Files outside your home folder"
                            checked={agentSettingsStore.settings.allowExternalPaths ?? false}
                            onchange={() => toggleSetting('allowExternalPaths')}
                          />
                        </SettingRow>
                      </div>

                      <div class="agent-subgroup">
                        <div class="agent-subheading">Memory</div>
                        <SettingRow
                          label="Remember explicit requests"
                          description="Save explicit project requests to project preferences. Manage learning across chats in Memory."
                        >
                          <SettingsToggle
                            label="Remember explicit requests"
                            checked={agentSettingsStore.settings.agentCanUpdatePreferences}
                            onchange={() => toggleSetting('agentCanUpdatePreferences')}
                          />
                        </SettingRow>
                      </div>
                    {:else if group.id === 'research'}
                      <div class="agent-subgroup">
                        <SettingRow
                          label="Local web search (DuckDuckGo)"
                          description="Choose local search or use the active provider’s verified search when supported."
                        >
                          <SegmentedChoice
                            label="Local web search mode"
                            value={agentSettingsStore.settings.localWebSearch ?? 'fallback'}
                            options={[
                              {
                                value: 'off',
                                label: 'Off',
                                description:
                                  'Use only the active provider’s verified native search. If unsupported, search is unavailable.',
                              },
                              {
                                value: 'fallback',
                                label: 'Fallback',
                                description:
                                  'Try the active provider’s verified native search first, then DuckDuckGo.',
                              },
                              {
                                value: 'on',
                                label: 'On',
                                description:
                                  'Use local DuckDuckGo directly, without another provider search request.',
                              },
                            ]}
                            onchange={(value) =>
                              agentSettingsStore.saveSettings(
                                { localWebSearch: value as 'off' | 'on' | 'fallback' },
                                { quietSuccess: true },
                              )}
                          />
                        </SettingRow>
                        <SettingRow
                          label="Multi-source research"
                          description="For complex research, ask agents to check 3–5 distinct sources where available and report missing evidence."
                        >
                          <SettingsToggle
                            label="Multi-source research"
                            checked={agentSettingsStore.settings.multiSourceResearch}
                            onchange={() => toggleSetting('multiSourceResearch')}
                          />
                        </SettingRow>
                      </div>
                    {/if}
                  </SettingGroup>
                {/each}
              </div>
            </section>
          </SettingsPage>
        </div>
      </div>
    {:else if agentSettingsStore.activeTab === 'skills'}
      <AgentSkillsPanel />

    {/if}
  </div>
</div>

<ConfirmDialog
  open={showResetConfirmation}
  title="Restore project agent defaults?"
  message="This replaces the current project's agent permissions, computer-use grants, workflow, quality, context, research, and routing settings with Koryphaios defaults. Preferences and skill files are not changed."
  confirmLabel="Restore defaults"
  variant="warning"
  onCancel={() => (showResetConfirmation = false)}
  onConfirm={() => {
    showResetConfirmation = false;
    void agentSettingsStore.resetSettings();
  }}
/>

<style>
  .agent-settings-shell {
    background: var(--color-surface-1);
  }

  .agent-settings-content {
    --agent-row-inset: 1.25rem;
  }

  .agent-settings-content,
  .agent-gutter {
    scrollbar-gutter: stable;
  }

  /* Non-scrolling strips (tabs, save errors) reserve the same scrollbar
     gutter as the scrolling page so their column lines up with it. */
  .agent-gutter {
    overflow: hidden;
  }

  /* Mirrors SettingsPage width="wide": same max width, centering and inline
     padding, so the tab strip shares the page's left edge. */
  .agent-column {
    width: 100%;
    max-width: calc(1080px + 64px);
    margin-inline: auto;
    padding-inline: 32px;
  }

  @media (max-width: 640px) {
    .agent-column {
      padding-inline: 16px;
    }
  }

  .agent-page-summary {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .agent-page-summary button {
    padding: 5px 9px;
    border-radius: 6px;
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
    font-size: 11px;
    white-space: nowrap;
    transition: background-color 150ms ease-out;
  }

  .agent-page-summary button:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }

  .agent-reset-action {
    display: inline-flex;
    min-height: 32px;
    align-items: center;
    gap: 6px;
    border-radius: 7px;
    padding: 0 9px;
    color: var(--color-text-muted);
    font-size: 11px;
    white-space: nowrap;
  }

  .agent-reset-action:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-accent) 70%, transparent);
    outline-offset: 1px;
  }

  .agent-reset-action:hover {
    background: var(--color-error-bg);
    color: var(--color-error);
  }

  .agent-panel {
    padding: 0.85rem var(--agent-row-inset);
  }

  .agent-subheading {
    padding: 0.85rem var(--agent-row-inset) 0.125rem;
    color: var(--color-text-muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }

  .agent-subnote {
    margin: 2px var(--agent-row-inset) 4px;
    color: var(--color-text-muted);
    font-size: 11px;
  }

  .agent-block-heading {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0 0 12px;
  }

  .agent-block-heading h3 {
    margin: 0;
    color: var(--color-text-primary);
    font-size: 14px;
    font-weight: 600;
  }

  .agent-block-heading p {
    margin: 0;
    color: var(--color-text-muted);
    font-size: 12px;
    line-height: 1.55;
  }

  .agent-card {
    overflow: hidden;
    border: 1px solid var(--color-border);
    border-radius: 1rem;
    background: var(--color-surface-1);
  }

  .agent-inline-setting {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem 0.75rem;
  }

  .agent-inline-setting > :last-child {
    margin-inline-start: auto;
  }

  .agent-option-track {
    display: flex;
    flex-wrap: wrap;
    justify-content: end;
    gap: 0.125rem;
    border-radius: 0.5rem;
    background: var(--color-surface-3);
    padding: 0.125rem;
  }

  .agent-message-table {
    container-type: inline-size;
  }

  .agent-message-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) repeat(2, minmax(0, 8.5rem)) 3rem;
    align-items: center;
    gap: 0.35rem 0.625rem;
    padding-block: 0.45rem;
  }

  .agent-message-row + .agent-message-row {
    border-top: 1px solid var(--color-border);
  }

  .agent-message-tier {
    color: var(--color-text-primary);
    font-size: 12px;
    font-weight: 500;
  }

  .agent-message-header {
    color: var(--color-text-muted);
    font-size: 11px;
    font-weight: 600;
  }

  @container (max-width: 32rem) {
    .agent-message-row {
      grid-template-columns: minmax(0, 1fr) repeat(2, minmax(0, 8.5rem)) minmax(2.7rem, max-content);
    }

    .agent-message-tier {
      grid-column: 1 / -1;
    }

    .agent-message-tier + div {
      grid-column: 2;
    }
  }

  .agent-tool-context {
    display: grid;
    grid-template-columns: minmax(0, 1fr) repeat(2, minmax(0, 15rem));
    gap: 0.75rem;
  }

  .agent-tool-context > :global(:first-child) {
    grid-column: 2;
  }

  .agent-inner-row :global(.setting-row) {
    padding-inline: 0;
  }

  .agent-text-button {
    border-radius: 6px;
    padding: 3px 8px;
    color: color-mix(in srgb, var(--color-accent) 45%, var(--color-text-primary));
    font-size: 12px;
    font-weight: 550;
  }

  .agent-text-button:hover {
    background: var(--color-surface-2);
  }

  .agent-text-button:focus-visible,
  .agent-page-summary button:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-accent) 70%, transparent);
    outline-offset: 1px;
  }

  .routing-explainer {
    margin-bottom: 22px;
    padding: 14px 16px;
    border-radius: 8px;
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
    font-size: 12px;
    line-height: 1.55;
  }

  .routing-explainer-title {
    color: var(--color-text-primary);
    font-weight: 600;
  }

  .routing-explainer ol {
    display: grid;
    gap: 4px;
    margin: 8px 0 0;
    padding-left: 18px;
    list-style: decimal;
  }

  .routing-explainer p {
    max-width: 78ch;
    margin: 8px 0 0;
    color: var(--color-text-muted);
  }

  .agent-settings-content :global(.agent-subpanel) {
    background: var(--color-surface-2);
  }

  @media (max-width: 640px) {
    .agent-settings-content {
      --agent-row-inset: 0.875rem;
    }
  }

</style>
