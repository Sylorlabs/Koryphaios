import type { SkillPreviewAssessment, SkillPreviewRelease } from './skill-invocations.svelte';
/**
 * Agent Settings Store
 *
 * Manages project-scoped agent behavior, permissions, and workflow preferences.
 * The backend response is authoritative; defaults are only an initial shell
 * until the current project settings have loaded.
 */

import { apiUrl } from '$lib/utils/api-url';
import { toastStore } from './toast.svelte';
import { apiFetch } from '$lib/api.svelte';
import { projectStore } from './project.svelte';
import {
  captureSkillEditScope,
  isCurrentSkillScope,
  skillScopeHeaders,
  skillScopeKey,
  type SkillEditScope,
} from '$lib/utils/skill-edit-scope';
import {
  defaultComputerUseSettings,
  resolveCriticMode,
  toolTierSnapshot,
  touchesOwnerPermissionPolicy,
  type EditableToolTier,
  type ToolAccessChoice,
  type ComputerUseSettings,
} from '@koryphaios/shared';

// ============================================================================
// Types
// ============================================================================

export interface SandboxSettings {
  /** Master sandbox toggle. 'auto' = sandbox plan/critic/worker only;
   *  'always' = sandbox all agent bash execution; 'off' = no sandbox. */
  mode: 'auto' | 'always' | 'off';
  /** When sandboxed, enforce the static command whitelist. */
  commandWhitelist: boolean;
  /** When sandboxed, block shell metacharacters (pipes, substitution, etc.). */
  metacharacters: boolean;
  /** When sandboxed, confine execution to the project working directory. */
  pathConfinement: boolean;
  /** When sandboxed, block network commands (curl, wget, ssh, etc.). */
  network: boolean;
  /** When sandboxed, block container tools (docker, podman, etc.). */
  containerTools: boolean;
}

export const DEFAULT_SANDBOX_SETTINGS: SandboxSettings = {
  mode: 'auto',
  commandWhitelist: true,
  metacharacters: true,
  pathConfinement: true,
  network: true,
  containerTools: true,
};

export interface AgentSettings {
  criticMode: import('@koryphaios/shared').CriticMode;
  /** Host-issued concurrency token; never persisted as authorization. */
  computerUseRevision?: string;
  ruleEnforcementLevel: 'strict' | 'moderate' | 'lenient';
  agentExecutionMode: 'auto' | 'single' | 'multi';
  workerCompletionNotification: import('@koryphaios/shared').WorkerCompletionNotification;
  workerCompletionCount: number;
  /** Project default worker-isolation preset; the composer sets it. */
  worktreeMode: 'auto' | 'always' | 'never';
  /** Default approval behavior exposed in the composer permission picker. */
  permissionMode: 'yolo' | 'guarded' | 'edits' | 'ask' | 'custom';
  preferencesEnabled: boolean;
  criticGateEnabled: boolean;
  gateStrictness: 'strict' | 'advisory' | 'off';
  intentInterview: 'off' | 'adaptive' | 'deep';
  goalPlanningDepth: 'minimal' | 'adaptive' | 'structured';
  automaticGoalDriving: boolean;
  designDiscovery: boolean;
  planApproval: 'always' | 'material' | 'never';
  modelQualification: 'enforce' | 'warn' | 'off';
  skillLearningMode: 'human-only' | 'propose-then-verify' | 'automatic';
  criticEnforcesPreferences: boolean;
  autoApplySafeFixes: boolean;
  confirmRuleViolations: boolean;
  messagingPermissionsByTier?: import('@koryphaios/shared').MessagingPermissionsByTier;
  autoRunTools: boolean;
  allowExternalPaths: boolean;
  /** Continue a turn a backend restart interrupted (once). Default on. */
  resumeInterruptedRuns?: boolean;
  managerModelAccess: Record<string, string[]>;
  restrictDelegationToPools: boolean;
  managerNotes: Record<string, string>;
  agentMemoryEnabled: boolean;
  agentCanUpdatePreferences: boolean;
  maxCriticIterations: number;
  approvalThresholdFiles: number;
  approvalThresholdLines: number;
  /** Apply the configured file/line approval thresholds. Off by default. */
  autonomyLimitsEnabled: boolean;
  /** First-party computer use has independent preset, role and app permission gates. */
  computerUse: ComputerUseSettings;
  /** Bash execution sandbox controls. */
  sandbox: SandboxSettings;
  /** Sub-agent (worker) approval policy: 'manager' | 'user' | 'auto'. */
  subAgentApproval: 'manager' | 'user' | 'auto';
  /** Approval rule for moving a session to another computer. */
  sessionTransferApproval?: 'preset' | 'ask' | 'allow';
  /** Tool names that always bypass approval prompts. */
  toolAllowlist: string[];
  /** Tool names that are always denied. */
  toolBlocklist: string[];
  /** Per-tier tool overrides. Keys are permissionMode values. */
  toolPermissionsByTier?: Record<string, { allow: string[]; block: string[]; ask?: string[] }>;
  toolPermissionOwner?: { id: string; name: string; inherited: boolean };
  /** Bash base-command patterns that bypass the sandbox safety prompt. */
  bashCommandAllowlist: string[];
  /** Bash base-command patterns that are always blocked without prompting. */
  bashCommandBlocklist: string[];
  /** Experimental: Local Web Search (DuckDuckGo) */
  localWebSearch: 'off' | 'on' | 'fallback';
  /** Experimental: Multi-source research requirements */
  multiSourceResearch: boolean;
  /** Context management: auto-stub stale tool outputs (recoverable via fetch_context) */
  contextPruningEnabled: boolean;
  /** Opt into a provider request that warms a cold first-turn cache while typing. */
  promptCacheColdPrewarmEnabled: boolean;
  /** Provider cache keepalive policy. */
  promptCacheKeepaliveMode: 'economic' | 'always' | 'off';
  /** Turns whose tool outputs stay full before auto-stubbing */
  contextKeepRecentTurns: number;
  /** Minimum tool-output size (chars) worth stubbing */
  contextPruneMinChars: number;
  /** Live context-usage report injected each turn so the agent self-manages */
  contextSelfAwareness: boolean;
  /** Per-tool view of its own results: full output, model summary, or name/time only. */
  toolContextPolicies: Record<string, 'full' | 'summary' | 'hidden'>;
  /** Compact a completed turn after it reaches the trusted context threshold. */
  autoCompactEnabled: boolean;
  /** Context-window percentage at which automatic compaction triggers. */
  autoCompactThreshold: number;
  /** Show complete reasoning blocks expanded in the chat feed by default */
  reasoningExpandedByDefault: boolean;
  skillCollisionChoices: Record<string, 'personal' | 'project'>;
  /**
   * Per-turn character budget for injected skill guidance. `null` (the default)
   * imposes no user limit — budgeting follows the model context window.
   */
  skillContextBudget: number | null;
  updatedAt?: number;
}

export interface CriticReviewResult {
  approved: boolean;
  canAutoFix: boolean;
  violations: Array<{
    rule: string;
    severity: 'critical' | 'error' | 'warning';
    message: string;
    file?: string;
    line?: number;
  }>;
  warnings: Array<{
    rule: string;
    message: string;
    suggestion: string;
  }>;
  suggestions: string[];
  requiredChanges: string[];
}

export interface AgentContext {
  settings: AgentSettings;
  preferences: string;
  rules: string;
  enforcementMessage: string;
}

export interface SkillRevision {
  name: string;
  description: string;
  source: 'personal' | 'project';
  state: 'active' | 'draft';
  path: string;
  storageVersion: 1 | 2;
  document: SkillDocumentSpec;
  sourceContent: string;
  coreInstructions: string;
  content: string;
  hash: string;
  metadata: {
    version: string;
    baseVersion: string;
    baseHash: string;
    parent?: string;
    broader: string[];
    facets: string[];
    depth: number;
    requires: string[];
    conflicts: string[];
    activation: string[];
    excludes: string[];
    invocationMode: 'model-invoked' | 'user-invoked';
    domains: string[];
    targetMedia: string[];
    contextBudget: number;
  };
  validation: {
    valid: boolean;
    errors: string[];
    warnings: string[];
    ignoredAuthorityClaims: string[];
  };
  compatibility?: {
    status: 'available' | 'unavailable';
    reason: string;
    supportingResources: string[];
  };
  /** True when a newer bundled version exists and the local copy has user edits. */
  bundledUpdateAvailable?: boolean;
  updateConflict?: SkillUpdateConflict;
}

export interface SkillRepresentationPreview {
  revisionHash: string;
  name: string;
  source: 'personal' | 'project';
  state: 'active' | 'draft';
  full: string;
  compact: string;
  minimal: string;
}

export type SkillUpdateConflictKind =
  'up-to-date' | 'no-bundled-change' | 'local-only' | 'clean-update' | 'conflict' | 'unknown-base';

export interface SkillUpdateConflict {
  kind: SkillUpdateConflictKind;
  isConflict: boolean;
  hasLocalEdits: boolean;
  hasBundledUpdate: boolean;
  baseFingerprint: string | null;
  localFingerprint: string;
  bundledFingerprint: string;
  summary: string;
}

export interface SkillSectionDiff {
  key: string;
  heading: string | null;
  status: 'same' | 'changed' | 'added' | 'removed';
  local: string | null;
  bundled: string | null;
  choosable: boolean;
}

export interface SkillSectionChoice {
  section: string;
  source: 'local' | 'bundled';
}

export type SkillFormatKind = 'markdown' | 'text' | 'html' | 'custom';
export type SkillRenderer = 'markdown' | 'plain' | 'html';

export interface SkillDocumentSpec {
  kind: SkillFormatKind;
  extension: string;
  renderer: SkillRenderer;
  mediaType: string;
}

export interface HarnessQualificationRecord {
  provider: string;
  model: string;
  harnessVersion: string;
  skill: string;
  role: 'worker' | 'critic';
  medium?: string;
  sampleSize: number;
  successes: number;
  quality: number;
  verification: number;
  updatedAt: string;
  evidence: string[];
}

export interface SkillPromotionGate {
  status: 'unmeasured' | 'insufficient-evidence' | 'blocked' | 'ready';
  candidateRuns: number;
  baselineRuns: number;
  distinctHarnesses: number;
  distinctProviders: number;
  distinctModels: number;
  humanBlindReviews: number;
  provenancedBlindReviews: number;
  passRate: number | null;
  quality: number | null;
  verification: number | null;
  baselineDelta: number | null;
  pairedBaselineCases: number;
  pairedBaselineCategories: string[];
  skillBaselinePassRateDelta: number | null;
  skillBaselineQualityDelta: number | null;
  skillBaselineVerificationDelta: number | null;
  routingObservations: number;
  routingPrecision: number | null;
  routingRecall: number | null;
  regressionCases: number;
  openRegressions: number;
  categoryCoverage: Record<string, number>;
  reasons: string[];
}

export interface SkillEvaluationCard {
  skill: string;
  revisionHash: string;
  cases: Array<{
    id: string;
    category: 'positive' | 'negative' | 'ambiguous' | 'adversarial' | 'full-task' | 'regression';
    prompt: string;
    expectedSelection: boolean;
    requiredEvidence: string[];
  }>;
  suite: {
    requiredCategories: Array<'positive' | 'negative' | 'ambiguous' | 'adversarial' | 'full-task'>;
    categories: Record<string, SkillEvaluationCard['cases']>;
  };
  gate: SkillPromotionGate;
  runs: Array<{
    id: string;
    provider: string;
    model: string;
    evaluator: string;
    passed: boolean;
    quality: number;
    verification: number;
    evidence: string[];
    recordedAt: string;
  }>;
}

export interface SkillHealthRecord {
  name: string;
  source: 'personal' | 'project';
  state: 'active' | 'draft';
  hash: string;
  version: string;
  steward: {
    agentId: string;
    displayLabel: string;
    provider: 'chatgpt-web';
    model: string;
    status: 'active' | 'paused' | 'orphaned';
    lastCompletedAt?: string;
    lastOutcome?: 'succeeded' | 'failed' | 'cancelled' | 'expired';
  } | null;
  lastBenchmarkAt: string | null;
  routingPrecision: number | null;
  routingRecall: number | null;
  qualityDelta: number | null;
  openRegressions: number;
  usageCount: number;
  lastUsedAt: string | null;
  conflicts: string[];
  dependencies: string[];
  promotionState: 'unmeasured' | 'insufficient-evidence' | 'blocked' | 'ready';
  preview?: SkillPreviewAssessment;
}

export interface SkillHealthSnapshot {
  generatedAt: string;
  release?: SkillPreviewRelease;
  records: SkillHealthRecord[];
  summary: {
    revisions: number;
    active: number;
    stewarded: number;
    ready: number;
    blocked: number;
    openRegressions: number;
    previewCounts?: Record<SkillPreviewAssessment['status'], number>;
  };
}

export interface SkillRevisionComparison {
  activeHash: string;
  draftHash: string;
  changed: boolean;
  active: string;
  draft: string;
  activeDocument: SkillDocumentSpec;
  draftDocument: SkillDocumentSpec;
}

export interface SkillConversionPreview {
  sourceDocument: SkillDocumentSpec;
  targetDocument: SkillDocumentSpec;
  sourceContent: string;
  convertedContent: string;
  coreInstructions: string;
  warnings: string[];
  lossy: boolean;
  draft?: SkillRevision;
}

export interface BundledSkillComparison {
  localHash: string;
  bundledHash: string;
  changed: boolean;
  local: string;
  bundled: string;
  localDocument: SkillDocumentSpec;
  bundledDocument: SkillDocumentSpec;
  updateConflict: SkillUpdateConflict;
  sections: SkillSectionDiff[];
  choosableSectionCount: number;
}

export interface SkillResolutionPreview {
  planningOnly: boolean;
  planningLimit: string;
  selected: Array<{
    skill: SkillRevision;
    reason: string;
    representation: 'full' | 'compact' | 'minimal' | 'reminder';
    contextCost: number;
    fullContextCost: number;
    omittedDetailChars: number;
  }>;
  collisions: Array<{ name: string; personalHash: string; projectHash: string }>;
  selectionConflicts: Array<{ left: string; right: string }>;
  hierarchyErrors: string[];
  omittedByBudget: string[];
  compressedByBudget: Array<{
    name: string;
    representation: 'compact' | 'minimal' | 'reminder';
    fullContextCost: number;
    contextCost: number;
    omittedDetailChars: number;
  }>;
  rejectedCandidates: Array<{ name: string; reason: string }>;
  rejectedCandidateCount: number;
  rejectedCandidatesTruncated: boolean;
  blocked: boolean;
  contextBudget: number;
  contextOverheadCost: number;
  totalContextCost: number;
}

// ============================================================================
// Default Settings
// ============================================================================

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  criticMode: 'auto',
  worktreeMode: 'auto',
  ruleEnforcementLevel: 'strict',
  agentExecutionMode: 'auto',
  workerCompletionNotification: 'per_agent',
  workerCompletionCount: 2,
  permissionMode: 'guarded',
  preferencesEnabled: true,
  criticGateEnabled: true,
  gateStrictness: 'strict',
  intentInterview: 'adaptive',
  goalPlanningDepth: 'adaptive',
  automaticGoalDriving: true,
  designDiscovery: true,
  planApproval: 'material',
  modelQualification: 'enforce',
  skillLearningMode: 'propose-then-verify',
  criticEnforcesPreferences: true,
  autoApplySafeFixes: false,
  confirmRuleViolations: true,
  messagingPermissionsByTier: {},
  autoRunTools: false,
  allowExternalPaths: false,
  resumeInterruptedRuns: true,
  managerModelAccess: {},
  restrictDelegationToPools: false,
  managerNotes: {},
  agentMemoryEnabled: true,
  agentCanUpdatePreferences: false,
  maxCriticIterations: 3,
  approvalThresholdFiles: 5,
  approvalThresholdLines: 100,
  autonomyLimitsEnabled: false,
  computerUse: defaultComputerUseSettings(),
  sandbox: { ...DEFAULT_SANDBOX_SETTINGS },
  subAgentApproval: 'manager',
  sessionTransferApproval: 'preset',
  toolAllowlist: [],
  toolBlocklist: [],
  toolPermissionsByTier: {},
  bashCommandAllowlist: [],
  bashCommandBlocklist: [],
  localWebSearch: 'fallback',
  multiSourceResearch: true,
  contextPruningEnabled: true,
  promptCacheColdPrewarmEnabled: false,
  promptCacheKeepaliveMode: 'economic',
  contextKeepRecentTurns: 8,
  contextPruneMinChars: 2000,
  contextSelfAwareness: true,
  toolContextPolicies: {},
  autoCompactEnabled: true,
  autoCompactThreshold: 80,
  reasoningExpandedByDefault: true,
  skillCollisionChoices: {},
  skillContextBudget: null,
};

// ============================================================================
// Store Factory
// ============================================================================

function createAgentSettingsStore() {
  let settings = $state<AgentSettings>(DEFAULT_AGENT_SETTINGS);
  let preferences = $state<{ exists: boolean; content: string; path: string } | null>(null);
  let isLoading = $state(false);
  let settingsSaving = $state(false);
  let toolPermissionSaving = $state(false);
  let settingsError = $state<string | null>(null);
  let settingsLoaded = $state(false);
  let settingsProjectPath = $state<string | null>(null);
  let activeTab = $state<'settings' | 'preferences' | 'skills'>('settings');
  let skills = $state<SkillRevision[]>([]);
  let loadedSkillScope = $state('');
  let skillLoadGeneration = 0;
  let healthGeneration = 0;
  let skillHealthTimer: ReturnType<typeof setTimeout> | undefined;
  const scopeVisible = () =>
    loadedSkillScope !== '' && loadedSkillScope === skillScopeKey(captureSkillEditScope());
  function adoptSkillScope(scope: SkillEditScope) {
    const key = skillScopeKey(scope);
    if (loadedSkillScope === key) return;
    loadedSkillScope = key;
    skills = [];
    skillHealth = null;
    skillEvaluationCards = {};
    bundledUpdateCount = 0;
  }
  const scopedSkillFetch = (scope: SkillEditScope, path: string, init: RequestInit = {}) =>
    apiFetch(
      apiUrl(path),
      { ...init, headers: { ...skillScopeHeaders(scope), ...init.headers } },
      undefined,
      scope.owner,
    );

  let skillQualifications = $state<HarnessQualificationRecord[]>([]);
  let skillEvaluationCards = $state<Record<string, SkillEvaluationCard>>({});
  let skillHealth = $state<SkillHealthSnapshot | null>(null);
  let skillComparison = $state<SkillRevisionComparison | null>(null);
  let bundledComparison = $state<BundledSkillComparison | null>(null);
  let skillResolutionPreview = $state<SkillResolutionPreview | null>(null);
  let isMergingSkill = $state(false);
  let bundledUpdateCount = $state(0);
  let lastCriticResult = $state<CriticReviewResult | null>(null);
  // Loads and saves share one revision so a slow initial/project load can
  // never overwrite a newer optimistic permission or settings change.
  let settingsRequestRevision = 0;
  let settingsMutationId = 0;

  // ========================================================================
  // Settings
  // ========================================================================

  async function loadSettings(): Promise<void> {
    const revision = ++settingsRequestRevision;
    const projectPath = projectStore.requestPath;
    if (settingsProjectPath !== projectPath) {
      settingsLoaded = false;
      settingsSaving = false;
    }
    isLoading = true;
    settingsError = null;
    try {
      const res = await apiFetch(
        apiUrl(
          '/api/agent/settings' +
            (projectPath ? '?projectRoot=' + encodeURIComponent(projectPath) : ''),
        ),
        { headers: { 'X-Koryphaios-Project': '' } },
      );
      const data = await res.json();
      if (!res.ok || !data.ok || !data.data) {
        throw new Error(data.error || `Agent settings returned ${res.status}`);
      }
      if (revision === settingsRequestRevision && projectStore.requestPath === projectPath) {
        settingsProjectPath = projectPath;
        settings = data.data;
        settingsLoaded = true;
      }
    } catch (err) {
      if (revision === settingsRequestRevision) {
        settingsError = err instanceof Error ? err.message : 'Could not load agent settings';
      }
    } finally {
      if (revision === settingsRequestRevision) isLoading = false;
    }
  }

  async function saveSettings(
    newSettings: Partial<AgentSettings>,
    options?: { quietSuccess?: boolean },
  ): Promise<boolean> {
    const ownerChange = touchesOwnerPermissionPolicy(newSettings);
    const projectPath = projectStore.requestPath;
    if (
      ownerChange &&
      (!settingsLoaded || settingsProjectPath !== projectPath || !settings.toolPermissionOwner)
    ) {
      toastStore.error('Reload agent settings before changing permissions.');
      return false;
    }
    if (ownerChange && (settingsSaving || toolPermissionSaving)) {
      toastStore.error('Wait for the current settings change to finish.');
      return false;
    }
    const mutation = ++settingsMutationId;
    const revision = ++settingsRequestRevision;
    const previousSettings = settings;
    settingsSaving = true;
    settingsError = null;
    // Keep controls stationary and responsive while the write happens. The
    // server response remains authoritative, but saving no longer blanks the
    // entire panel or waits before moving a switch/stepper.
    const criticMode = resolveCriticMode(newSettings, resolveCriticMode(settings));
    settings = { ...settings, ...newSettings, criticMode, criticGateEnabled: criticMode !== 'off' };
    try {
      const res = await apiFetch(apiUrl('/api/agent/settings'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Koryphaios-Project': '' },
        body: JSON.stringify({
          ...newSettings,
          ...(projectPath ? { projectRoot: projectPath } : {}),
          computerUseRevision: previousSettings.computerUseRevision,
          ...(ownerChange ? { toolPermissionOwner: previousSettings.toolPermissionOwner!.id } : {}),
        }),
      });

      if (res.ok) {
        const data = await res.json();
        if (data.ok) {
          if (revision === settingsRequestRevision && projectStore.requestPath === projectPath) {
            settingsProjectPath = projectPath;
            settings = data.data;
            settingsLoaded = true;
          }
          if (!options?.quietSuccess) {
            toastStore.success('Agent settings saved');
          }
          return true;
        }
      }
      if (res.status === 409) {
        const data = await res.json().catch(() => ({}));
        throw new Error(
          data.error || 'Permissions changed elsewhere. Reload settings before saving again.',
        );
      }
      throw new Error('The backend did not persist the agent setting');
    } catch (err) {
      if (revision === settingsRequestRevision && projectStore.requestPath === projectPath)
        settings = previousSettings;
      settingsError = err instanceof Error ? err.message : 'Could not save agent settings';
      toastStore.error(settingsError);
      return false;
    } finally {
      if (mutation === settingsMutationId) settingsSaving = false;
    }
  }

  async function saveToolPermission(
    tier: EditableToolTier,
    operation: 'set' | 'reset',
    tool?: string,
    choice?: ToolAccessChoice,
  ): Promise<boolean> {
    const projectPath = projectStore.currentPath;
    const owner = settings.toolPermissionOwner;
    if (
      !projectPath ||
      !owner ||
      !settingsLoaded ||
      settingsProjectPath !== projectPath ||
      settingsSaving ||
      toolPermissionSaving
    )
      return false;
    const expected = toolTierSnapshot(settings, tier);
    const revision = ++settingsRequestRevision;
    toolPermissionSaving = true;
    settingsError = null;
    try {
      // The endpoint receives the captured project in JSON, not the mutable
      // active chat header; this also supports Unicode project paths.
      const response = await apiFetch(apiUrl('/api/agent/settings/tool-permission'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Koryphaios-Project': '' },
        body: JSON.stringify({
          projectRoot: projectPath,
          owner: owner.id,
          tier,
          expected,
          operation,
          tool,
          choice,
        }),
      });
      const result = await response.json();
      if (!response.ok || !result.ok || !result.data) {
        if (response.status === 409 && projectStore.currentPath === projectPath) {
          toastStore.error(
            'Permissions changed elsewhere. Reloading; review the current tier before retrying.',
          );
          await loadSettings();
          return false;
        }
        throw new Error(result.error || 'Could not save tool permission');
      }
      if (revision === settingsRequestRevision && projectStore.currentPath === projectPath) {
        settings = result.data;
        settingsProjectPath = projectPath;
        settingsLoaded = true;
      }
      return true;
    } catch (err) {
      if (revision === settingsRequestRevision && projectStore.currentPath === projectPath) {
        settingsError = err instanceof Error ? err.message : 'Could not save tool permission';
        toastStore.error(settingsError);
      }
      return false;
    } finally {
      toolPermissionSaving = false;
    }
  }

  async function resetSettings(): Promise<boolean> {
    const owner = settings.toolPermissionOwner;
    const projectPath = projectStore.requestPath;
    if (!settingsLoaded || settingsProjectPath !== projectPath || !owner) {
      toastStore.error('Reload agent settings before resetting permissions.');
      return false;
    }
    if (settingsSaving || toolPermissionSaving) return false;
    const revision = ++settingsRequestRevision;
    const mutation = ++settingsMutationId;
    settingsSaving = true;
    settingsError = null;
    try {
      const res = await apiFetch(apiUrl('/api/agent/settings/reset'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Koryphaios-Project': '' },
        body: JSON.stringify({
          toolPermissionOwner: owner.id,
          ...(projectPath ? { projectRoot: projectPath } : {}),
        }),
      });

      if (res.ok) {
        const data = await res.json();
        if (data.ok) {
          if (revision === settingsRequestRevision && projectStore.requestPath === projectPath) {
            settings = data.data;
            settingsProjectPath = projectPath;
            settingsLoaded = true;
            toastStore.success('Agent settings reset to defaults');
          }
          return true;
        }
      }
      throw new Error('The backend did not reset agent settings');
    } catch (err) {
      if (revision === settingsRequestRevision && projectStore.requestPath === projectPath) {
        settingsError = err instanceof Error ? err.message : 'Could not reset agent settings';
        toastStore.error(settingsError);
      }
      return false;
    } finally {
      if (mutation === settingsMutationId) settingsSaving = false;
    }
  }

  // ========================================================================
  // Preferences
  // ========================================================================

  async function loadPreferences(): Promise<void> {
    try {
      const res = await apiFetch(apiUrl('/api/agent/preferences'));

      if (res.ok) {
        const data = await res.json();
        if (data.ok) {
          preferences = data.data;
        }
      }
    } catch (err) {
      console.error('Failed to load preferences:', err);
    }
  }

  async function savePreferences(content: string): Promise<boolean> {
    isLoading = true;
    try {
      const res = await apiFetch(apiUrl('/api/agent/preferences'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      });

      if (res.ok) {
        const data = await res.json();
        if (data.ok) {
          preferences = { ...preferences, content, exists: true } as typeof preferences;
          toastStore.success('Project preferences saved locally');
          return true;
        }
      }
      throw new Error('Failed to save');
    } catch (err) {
      toastStore.error('Failed to save preferences');
      return false;
    } finally {
      isLoading = false;
    }
  }

  async function initializePreferences(): Promise<void> {
    try {
      const res = await apiFetch(apiUrl('/api/agent/preferences/init'), { method: 'POST' });

      if (res.ok) {
        const data = await res.json();
        if (data.ok) {
          preferences = data.data;
          toastStore.success('Preferences initialized with template');
        }
      }
    } catch (err) {
      toastStore.error('Failed to initialize preferences');
    }
  }

  async function loadSkills(): Promise<void> {
    const scope = captureSkillEditScope();
    if (!scope) return;
    adoptSkillScope(scope);
    const generation = ++skillLoadGeneration;
    try {
      const res = await scopedSkillFetch(scope, '/api/agent/skills');
      const data = await res.json();
      if (generation !== skillLoadGeneration || !isCurrentSkillScope(scope)) return;
      if (res.ok && data.ok) skills = data.data;
      await loadSkillHealth();
      if (generation !== skillLoadGeneration || !isCurrentSkillScope(scope)) return;
      await fetchBundledUpdateCount();
      if (
        generation === skillLoadGeneration &&
        isCurrentSkillScope(scope) &&
        bundledUpdateCount > 0
      )
        toastStore.info(
          `${bundledUpdateCount} skill${bundledUpdateCount > 1 ? 's have' : ' has'} a bundled update available. Open the Skills tab to review.`,
        );
    } catch (err) {
      console.error('Failed to load skills:', err);
    }
  }

  async function loadSkillHealth(): Promise<void> {
    const scope = captureSkillEditScope();
    if (!scope) return;
    const generation = ++healthGeneration;
    try {
      const res = await scopedSkillFetch(scope, '/api/agent/skills/health');
      const data = await res.json();
      if (
        generation === healthGeneration &&
        isCurrentSkillScope(scope) &&
        scopeVisible() &&
        res.ok &&
        data.ok
      )
        skillHealth = data.data;
    } catch (err) {
      console.error('Failed to load skill health:', err);
    }
  }

  async function fetchBundledUpdateCount(): Promise<void> {
    const scope = captureSkillEditScope();
    if (!scope) return;
    try {
      const res = await scopedSkillFetch(scope, '/api/agent/skills/bundled-updates/count');
      const data = await res.json();
      if (isCurrentSkillScope(scope) && scopeVisible() && res.ok && data.ok)
        bundledUpdateCount = data.data.count;
    } catch {}
  }

  async function loadSkillQualifications(): Promise<void> {
    try {
      const res = await apiFetch(apiUrl('/api/agent/skills/qualifications'));
      const data = await res.json();
      if (res.ok && data.ok) skillQualifications = data.data;
    } catch (err) {
      console.error('Failed to load skill qualifications:', err);
    }
  }

  async function readSkillRepresentationPreview(
    skill: SkillRevision, signal?: AbortSignal,
  ): Promise<SkillRepresentationPreview> {
    const scope = captureSkillEditScope();
    if (!scope || !scopeVisible()) throw new Error('Select a local skill project.');
    const query = new URLSearchParams({ source: skill.source, state: skill.state, hash: skill.hash });
    const res = await scopedSkillFetch(scope, `/api/agent/skills/${encodeURIComponent(skill.name)}/representations?${query}`, { signal });
    const response = await res.json();
    const data = response.data as SkillRepresentationPreview | undefined;
    if (signal?.aborted || !isCurrentSkillScope(scope) || !scopeVisible()) throw new Error('Skill scope changed.');
    if (!res.ok || !response.ok || !data || data.revisionHash !== skill.hash ||
        data.name !== skill.name || data.source !== skill.source || data.state !== skill.state ||
        !skills.some(row => row.name === skill.name && row.source === skill.source && row.state === skill.state && row.hash === skill.hash) ||
        !(['full','compact','minimal'] as const).every(mode => typeof data[mode] === 'string' && data[mode].length <= 200_000)) {
      throw new Error('Saved skill instructions unavailable. Reload the revision.');
    }
    return data;
  }

  async function loadSkillEvaluationCard(skill: SkillRevision): Promise<void> {
    const scope = captureSkillEditScope();
    if (!scope || !scopeVisible()) return;
    const key = `${skill.source}:${skill.name}:${skill.state}:${skill.hash}`;
    if (skillEvaluationCards[key]) return;
    try {
      const query = new URLSearchParams({ source: skill.source, state: skill.state });
      const res = await scopedSkillFetch(
        scope,
        `/api/agent/skills/${skill.name}/evaluation-card?${query}`,
      );
      const data = await res.json();
      // Backend route resolves the current source/state, not the requested
      // revision hash. Drop a response unless that same revision still exists.
      if (
        isCurrentSkillScope(scope) &&
        scopeVisible() &&
        res.ok &&
        data.ok &&
        data.data?.revisionHash === skill.hash &&
        skills.some(
          (row) =>
            row.source === skill.source &&
            row.name === skill.name &&
            row.state === skill.state &&
            row.hash === skill.hash,
        )
      )
        skillEvaluationCards = { ...skillEvaluationCards, [key]: data.data };
    } catch (err) {
      console.error('Failed to load skill evaluation card:', err);
    }
  }

  async function createSkillDraft(input: {
    source: 'personal' | 'project';
    name: string;
    description: string;
    instructions: string;
    domains: string[];
    activation: string[];
    shouldTrigger: string[];
    shouldNotTrigger: string[];
    evidence: string[];
    broader?: string[];
    facets?: string[];
    requires?: string[];
    conflicts?: string[];
    excludes?: string[];
    targetMedia?: string[];
    depth?: number;
    contextBudget?: number;
    document?: SkillDocumentSpec;
    sourceContent?: string;
    coreInstructions?: string;
  }): Promise<SkillRevision | null> {
    try {
      const res = await apiFetch(apiUrl('/api/agent/skills'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error);
      await loadSkills();
      toastStore.success('Skill draft created');
      return data.data as SkillRevision;
    } catch (err: unknown) {
      toastStore.error(
        (err instanceof Error ? err.message : String(err)) ?? 'Failed to create skill draft',
      );
      return null;
    }
  }

  async function createFreeformSkillDraft(input: {
    source: 'personal' | 'project';
    name: string;
    description: string;
    instructions: string;
  }): Promise<SkillRevision | null> {
    try {
      const res = await apiFetch(apiUrl('/api/agent/skills/freeform'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error);
      await loadSkills();
      toastStore.success('Freeform skill draft created');
      return data.data as SkillRevision;
    } catch (err: unknown) {
      toastStore.error(
        (err instanceof Error ? err.message : String(err)) ?? 'Failed to create skill draft',
      );
      return null;
    }
  }

  /** Quiet CAS mutation. Never refresh or publish global selection while a
   * caller is awaiting; it first merges the exact in-flight edit snapshot. */
  async function persistSkillDraft(
    scope: SkillEditScope,
    skill: SkillRevision,
    sourceContent: string,
    coreInstructions: string,
  ): Promise<
    { kind: 'saved'; skill: SkillRevision } | { kind: 'error' | 'conflict'; message: string }
  > {
    if (!isCurrentSkillScope(scope))
      return { kind: 'error', message: 'Return to the original project and owner to save.' };
    try {
      let body = sourceContent;
      if (skill.storageVersion === 1) {
        const split = (value: string) => value.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n)([\s\S]*)$/);
        const original = split(skill.content),
          edited = split(sourceContent);
        if ((original?.[1] ?? '') !== (edited?.[1] ?? ''))
          return {
            kind: 'error',
            message:
              'Legacy frontmatter changes cannot be saved by the native draft editor. Restore the metadata or use explicit format conversion.',
          };
        body = edited?.[2] ?? sourceContent;
      }
      const res = await scopedSkillFetch(scope, `/api/agent/skills/${skill.name}/draft`, {
        method: 'PUT',
        body: JSON.stringify({
          source: skill.source,
          document: skill.document,
          sourceContent: body,
          coreInstructions: skill.storageVersion === 1 ? body.trim() : coreInstructions.trim(),
          expectedHash: skill.hash,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok)
        return {
          kind: res.status === 409 ? 'conflict' : 'error',
          message: String(data.error ?? 'Draft save failed'),
        };
      const saved = data.data as SkillRevision;
      if (
        saved?.name !== skill.name ||
        saved.source !== skill.source ||
        saved.state !== 'draft' ||
        saved.storageVersion !== 2 ||
        !saved.hash ||
        saved.sourceContent !== body ||
        saved.coreInstructions !==
          (skill.storageVersion === 1 ? body.trim() : coreInstructions.trim())
      )
        return { kind: 'error', message: 'Unexpected draft receipt; edits retained.' };
      return { kind: 'saved', skill: saved };
    } catch (error) {
      return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
    }
  }

  function publishSavedSkill(scope: SkillEditScope, saved: SkillRevision) {
    if (!isCurrentSkillScope(scope) || !scopeVisible()) return;
    ++skillLoadGeneration;
    ++healthGeneration;
    const index = skills.findIndex(
      (row) => row.name === saved.name && row.source === saved.source && row.state === 'draft',
    );
    if (index >= 0) skills = skills.map((row, i) => (i === index ? saved : row));
    else skills = [...skills, saved];
    // Existing health/evaluation evidence is revision-specific and must not
    // be claimed by the new draft. Coalesce expensive authoritative refresh.
    skillHealth = null;
    if (skillHealthTimer) clearTimeout(skillHealthTimer);
    skillHealthTimer = setTimeout(() => {
      if (isCurrentSkillScope(scope)) void loadSkillHealth();
    }, 1000);
  }

  async function saveSkillDraft(
    skill: SkillRevision,
    sourceContent: string,
    coreInstructions = skill.coreInstructions,
  ): Promise<SkillRevision | null> {
    const scope = captureSkillEditScope();
    if (!scope) return null;
    const result = await persistSkillDraft(scope, skill, sourceContent, coreInstructions);
    if (result.kind !== 'saved') {
      toastStore.error(result.message);
      return null;
    }
    publishSavedSkill(scope, result.skill);
    toastStore.success('Skill saved as draft');
    return result.skill;
  }

  async function convertSkill(
    skill: SkillRevision,
    document: SkillDocumentSpec,
    dryRun = true,
  ): Promise<SkillConversionPreview | null> {
    try {
      const res = await apiFetch(apiUrl(`/api/agent/skills/${skill.name}/convert`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: skill.source,
          state: skill.state,
          document,
          dryRun,
          expectedHash: skill.hash,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error);
      if (!dryRun) {
        await loadSkills();
        toastStore.success('Converted draft created for review');
      }
      return data.data as SkillConversionPreview;
    } catch (err: unknown) {
      toastStore.error((err instanceof Error ? err.message : String(err)) ?? 'Conversion failed');
      return null;
    }
  }

  async function testAndActivateSkill(
    skill: SkillRevision,
    scope = captureSkillEditScope(),
  ): Promise<SkillRevision | null> {
    if (!scope || !isCurrentSkillScope(scope)) return null;
    try {
      const testRes = await scopedSkillFetch(scope, `/api/agent/skills/${skill.name}/test`, {
        method: 'POST',
        body: JSON.stringify({ source: skill.source, state: 'draft', expectedHash: skill.hash }),
      });
      const tested = await testRes.json();
      if (!testRes.ok || !tested.ok || !tested.data.passed)
        throw new Error('Trigger tests did not pass');
      if (!isCurrentSkillScope(scope))
        throw new Error('Return to the original project before activating.');
      const res = await scopedSkillFetch(scope, `/api/agent/skills/${skill.name}/activate`, {
        method: 'POST',
        body: JSON.stringify({ source: skill.source, expectedHash: skill.hash }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error);
      if (isCurrentSkillScope(scope)) {
        await loadSkills();
        toastStore.success('Validated skill activated');
      }
      return data.data as SkillRevision;
    } catch (error) {
      toastStore.error(error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  async function compareSkillDraft(skill: SkillRevision): Promise<boolean> {
    try {
      const query = new URLSearchParams({ source: skill.source });
      const res = await apiFetch(apiUrl(`/api/agent/skills/${skill.name}/compare?${query}`));
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error);
      skillComparison = data.data;
      return true;
    } catch (err: unknown) {
      skillComparison = null;
      toastStore.error(
        (err instanceof Error ? err.message : String(err)) ??
          'Active and draft revisions are required',
      );
      return false;
    }
  }

  async function compareBundledSkillFn(skill: SkillRevision): Promise<boolean> {
    try {
      const res = await apiFetch(apiUrl(`/api/agent/skills/${skill.name}/compare-bundled`));
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error);
      bundledComparison = data.data;
      return true;
    } catch (err: unknown) {
      bundledComparison = null;
      toastStore.error(
        (err instanceof Error ? err.message : String(err)) ??
          'Failed to compare with bundled version',
      );
      return false;
    }
  }

  async function applyBundledSkillUpdate(
    skill: SkillRevision,
    choice: 'replace' | 'merge' | 'keep-local' | 'merge-with-agent' | 'cherry-pick',
    sectionChoices?: SkillSectionChoice[],
  ): Promise<SkillRevision | null> {
    if (choice === 'merge-with-agent') isMergingSkill = true;
    try {
      const res = await apiFetch(apiUrl(`/api/agent/skills/${skill.name}/update-default`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          choice,
          expectedHash: skill.hash,
          ...(sectionChoices ? { sectionChoices } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error);
      await loadSkills();
      skillComparison = null;
      bundledComparison = null;
      const messages: Record<typeof choice, string> = {
        merge: 'Bundled update saved as a draft',
        'merge-with-agent': 'Agent merged draft saved. Review and activate it',
        replace: 'Skill replaced with bundled version',
        'keep-local': 'Kept your local version',
        'cherry-pick': 'Cherry-picked sections saved as a draft for review',
      };
      toastStore.success(messages[choice] ?? 'Skill update choice applied');
      return data.data as SkillRevision;
    } catch (err: unknown) {
      toastStore.error(
        (err instanceof Error ? err.message : String(err)) ?? 'Failed to apply bundled update',
      );
      return null;
    } finally {
      isMergingSkill = false;
    }
  }

  async function previewSkillResolution(
    prompt: string,
    collisionChoices: Record<string, 'personal' | 'project'> = {},
  ): Promise<boolean> {
    try {
      const res = await apiFetch(apiUrl('/api/agent/skills/resolve'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, options: { collisionChoices } }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error);
      const preview = data.data as Partial<SkillResolutionPreview>;
      skillResolutionPreview = {
        planningOnly: preview.planningOnly ?? true,
        planningLimit:
          preview.planningLimit ??
          'Final manager selection is recomputed against live model and context limits at run time.',
        selected: (preview.selected ?? []).map((item) => ({
          ...item,
          representation: item.representation ?? 'full',
          contextCost: item.contextCost ?? 0,
          fullContextCost: item.fullContextCost ?? item.contextCost ?? 0,
          omittedDetailChars: item.omittedDetailChars ?? 0,
        })),
        collisions: preview.collisions ?? [],
        selectionConflicts: preview.selectionConflicts ?? [],
        hierarchyErrors: preview.hierarchyErrors ?? [],
        omittedByBudget: preview.omittedByBudget ?? [],
        compressedByBudget: preview.compressedByBudget ?? [],
        rejectedCandidates: preview.rejectedCandidates ?? [],
        rejectedCandidateCount:
          preview.rejectedCandidateCount ?? preview.rejectedCandidates?.length ?? 0,
        rejectedCandidatesTruncated: preview.rejectedCandidatesTruncated ?? false,
        blocked: preview.blocked ?? true,
        contextBudget: preview.contextBudget ?? preview.totalContextCost ?? 0,
        contextOverheadCost: preview.contextOverheadCost ?? 0,
        totalContextCost: preview.totalContextCost ?? 0,
      };
      return true;
    } catch (err: unknown) {
      skillResolutionPreview = null;
      toastStore.error(
        (err instanceof Error ? err.message : String(err)) ?? 'Failed to preview skill selection',
      );
      return false;
    }
  }

  // ========================================================================
  // Context & Enforcement
  // ========================================================================

  async function loadContext(): Promise<AgentContext | null> {
    try {
      const res = await apiFetch(apiUrl('/api/agent/context'));

      if (res.ok) {
        const data = await res.json();
        if (data.ok) {
          return data.data;
        }
      }
      return null;
    } catch (err) {
      console.error('Failed to load agent context:', err);
      return null;
    }
  }

  async function runCriticReview(
    code: string,
    filePath: string,
    changeDescription: string,
  ): Promise<CriticReviewResult | null> {
    isLoading = true;
    try {
      const res = await apiFetch(apiUrl('/api/agent/critic-review'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, filePath, changeDescription }),
      });

      if (res.ok) {
        const data = await res.json();
        if (data.ok) {
          lastCriticResult = data.data;
          return data.data;
        }
      }
      return null;
    } catch (err) {
      console.error('Critic review failed:', err);
      return null;
    } finally {
      isLoading = false;
    }
  }

  // ========================================================================
  // Bulk Operations
  // ========================================================================

  async function loadSettingsAndPreferences(): Promise<void> {
    isLoading = true;
    try {
      await Promise.all([loadSettings(), loadPreferences()]);
    } finally {
      isLoading = false;
    }
  }

  async function loadAll(): Promise<void> {
    isLoading = true;
    try {
      await Promise.all([
        loadSettings(),
        loadPreferences(),
        loadSkills(),
        loadSkillQualifications(),
      ]);
    } finally {
      isLoading = false;
    }
  }

  function setActiveTab(tab: 'settings' | 'preferences' | 'skills'): void {
    activeTab = tab;
  }

  // ========================================================================
  // Getters
  // ========================================================================

  return {
    // State
    get settings() {
      return settings;
    },
    get preferences() {
      return preferences;
    },
    get isLoading() {
      return isLoading;
    },
    get settingsSaving() {
      return settingsSaving;
    },
    get settingsError() {
      return settingsError;
    },
    get settingsLoaded() {
      return settingsLoaded;
    },
    get activeTab() {
      return activeTab;
    },
    get lastCriticResult() {
      return lastCriticResult;
    },
    get skillEditScope() {
      return scopeVisible() ? captureSkillEditScope() : null;
    },
    get skills() {
      return scopeVisible() ? skills : [];
    },
    get skillQualifications() {
      return skillQualifications;
    },
    get skillEvaluationCards() {
      return scopeVisible() ? skillEvaluationCards : {};
    },
    get skillHealth() {
      return scopeVisible() ? skillHealth : null;
    },
    get skillComparison() {
      return skillComparison;
    },
    get bundledComparison() {
      return bundledComparison;
    },
    get skillResolutionPreview() {
      return skillResolutionPreview;
    },
    get isMergingSkill() {
      return isMergingSkill;
    },
    get bundledUpdateCount() {
      return bundledUpdateCount;
    },

    get criticActive() {
      return settings.criticGateEnabled;
    },
    get strictMode() {
      return settings.ruleEnforcementLevel === 'strict';
    },

    // Settings
    loadSettings,
    saveSettings,
    saveToolPermission,
    get toolPermissionReady() {
      return (
        !toolPermissionSaving &&
        settingsLoaded &&
        settingsProjectPath === projectStore.currentPath &&
        !!settings.toolPermissionOwner &&
        !!projectStore.currentPath
      );
    },
    resetSettings,

    // Preferences
    loadPreferences,
    savePreferences,
    initializePreferences,
    loadSkills,
    loadSkillHealth,
    loadSkillQualifications,
    loadSkillEvaluationCard,
    readSkillRepresentationPreview,
    createSkillDraft,
    createFreeformSkillDraft,
    saveSkillDraft,
    persistSkillDraft,
    publishSavedSkill,
    convertSkill,
    testAndActivateSkill,
    compareSkillDraft,
    compareBundledSkill: compareBundledSkillFn,
    applyBundledSkillUpdate,
    previewSkillResolution,
    fetchBundledUpdateCount,

    // Context & Enforcement
    loadContext,
    runCriticReview,

    // Bulk
    loadSettingsAndPreferences,
    loadAll,
    setActiveTab,
  };
}

export const agentSettingsStore = createAgentSettingsStore();
