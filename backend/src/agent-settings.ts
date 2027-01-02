import { roleGuidanceSource, type RoleGuidanceRole } from '@koryphaios/shared';
import { sessionSettingsRoot } from './kory/session-workspace';
import { canonicalizePath } from './runtime/platform';
/**
 * Agent Settings System
 *
 * Manages agent behavior, rule enforcement, and workflow preferences.
 * Rules are ALWAYS applied - no option to disable.
 * Critic strongly enforces rules and workflow from preferences.md
 */

import { effectiveComputerPolicy, revokeComputerAuthority } from './computer-use/authority';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  lstatSync,
  rmSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import {
  defaultComputerUseSettings,
  type ComputerUseSettings,
  type SessionAgentOverrides,
  resolveCriticMode,
  DEFAULT_MESSAGING_PERMISSIONS,
  type MessagingPermissionsByTier,
  type MessagingTierKey,
  type FallbackChainSettings,
  normalizeFallbackChainSettings,
} from '@koryphaios/shared';
import { mergeComputerUseSettings, normalizeComputerUseSettings } from './computer-use/settings';
import { MIN_SKILL_CONTEXT_BUDGET } from './kory/skills';
import { normalizeToolContextMode } from './tool-context-policy';
import { stopComputerUse } from './computer-use/control';
import { wsBroker } from './pubsub';
import { getSessionAgentOverrides } from './stores/session-agent-overrides';
import {
  resolveMemoryRoot,
  workflowPreferencesPath,
  readScopedWorkflowPreferences,
  writeScopedWorkflowPreferences,
  initializeScopedWorkflowPreferences,
  isUnfilledMemoryTemplate,
} from './memory/unified-memory';
import { serverLog } from './logger';

// ============================================================================
// Configuration
// ============================================================================

export const AGENT_SETTINGS_CONFIG = {
  PREFERENCES_FILE: '.koryphaios/preferences.md',
  RULES_ENFORCEMENT: {
    STRICT: 'strict', // Critic blocks violations
    MODERATE: 'moderate', // Critic warns on violations
    LENIENT: 'lenient', // Critic suggests improvements
  },
} as const;

// ============================================================================
// Types
// ============================================================================

export interface AgentSettings {
  /** Auto selects consequential work for independent review; always reviews every eligible response. */
  criticMode: import('@koryphaios/shared').CriticMode;
  /** Independent, deny-dominant desktop policy; available by default even in YOLO. */
  computerUse: ComputerUseSettings;
  /** Rule enforcement level - always applied, but critic can be strict/moderate/lenient */
  ruleEnforcementLevel: 'strict' | 'moderate' | 'lenient';

  /** Agent orchestration mode preference. Auto lets Kory decide when to delegate. */
  agentExecutionMode: 'auto' | 'single' | 'multi';
  workerCompletionNotification: import('@koryphaios/shared').WorkerCompletionNotification;
  workerCompletionCount: number;

  /** Delegated-worker isolation preset. 'auto' lets the manager choose per
   *  task, 'always' forces git worktrees, 'never' writes workers straight into
   *  the chat checkout where parallel workers can collide. */
  worktreeMode: 'auto' | 'always' | 'never';

  /** Whether to use preferences.md for workflow guidance */
  preferencesEnabled: boolean;

  /** Fallback chains: a `default` for every role plus optional per-role chains
   *  (manager, worker, critic). A per-chat override lives on the session. */
  fallbackChains: FallbackChainSettings;

  /** Allow the image renderer/tools to serve files OUTSIDE the home directory
   *  (external drives, mounted volumes). Off by default. */
  allowExternalPaths: boolean;

  /** After a backend restart interrupts a running turn, admit one host-authored
   *  continuation of it. Stopped-by-user turns never resume. */
  resumeInterruptedRuns: boolean;

  /** Per-category model allowlist for the manager's routing. Key = worker
   *  domain ('general' | 'ui' | 'frontend' | 'backend' | 'review' | 'test'
   *  | 'critic'); value = provider:model identities the manager may pick for
   *  that category.
   *  Empty/missing = all available models allowed. */
  managerModelAccess: Record<string, string[]>;

  /** When true, delegate_to_worker may only use the configured category pool
   *  (the pre-v2 gate). Default false: pools are the preferred default when no
   *  model is named, and any connected, chat-capable provider:model can be
   *  requested explicitly. */
  restrictDelegationToPools: boolean;

  /** Role-specific standing guidance; kept under the legacy storage key
   *  for backwards compatibility. See roleGuidanceSource. */
  managerNotes: Record<string, string>;

  /** Critic gate enabled - critic reviews all changes */
  criticGateEnabled: boolean;

  /** Strict blocks completion, advisory reports failures, off marks results unverified. */
  gateStrictness: 'strict' | 'advisory' | 'off';

  /** How aggressively Kory resolves material ambiguity before implementation. */
  intentInterview: 'off' | 'adaptive' | 'deep';
  /** How much up-front checklist planning Goal Mode performs. */
  goalPlanningDepth: 'minimal' | 'adaptive' | 'structured';
  /** Let Goal Mode advance one eligible checklist item at a time. */
  automaticGoalDriving: boolean;

  /** Whether design discovery is offered for materially ambiguous interface work. */
  designDiscovery: boolean;

  /** When an implementation plan requires explicit approval. */
  planApproval: 'always' | 'material' | 'never';

  /** Enforce empirically qualified provider/model roles. */
  modelQualification: 'enforce' | 'warn' | 'off';

  /** Controls whether locally learned workflow changes may be proposed or applied. */
  skillLearningMode: 'human-only' | 'propose-then-verify' | 'automatic';

  /** Critic enforces preferences.md workflow strictly */
  criticEnforcesPreferences: boolean;

  /** Auto-apply fixes that don't violate rules */
  autoApplySafeFixes: boolean;

  /** Require confirmation for rule violations */
  confirmRuleViolations: boolean;

  /** Per-tier overrides for messaging *other* chats. Missing cells fall back
   *  to DEFAULT_MESSAGING_PERMISSIONS; messaging inside the same chat is
   *  always allowed regardless. */
  messagingPermissionsByTier?: MessagingPermissionsByTier;

  /** In Custom mode, allow routine non-edit tools without a per-action prompt. */
  autoRunTools: boolean;

  /** Agent memory - allow agents to update memory files */
  agentMemoryEnabled: boolean;

  /** Agent can update preferences.md based on learned patterns */
  agentCanUpdatePreferences: boolean;

  /** Max iterations for critic review loop */
  maxCriticIterations: number;

  /** Require human approval for changes that modify >N files */
  approvalThresholdFiles: number;

  /** Require human approval for changes >N lines */
  approvalThresholdLines: number;

  /** Experimental: Local Web Search (DuckDuckGo) */
  localWebSearch: 'off' | 'on' | 'fallback';

  /** Experimental: Multi-source research requirements */
  multiSourceResearch: boolean;

  /** Context management: auto-stub stale tool outputs (recoverable via fetch_context). */
  contextPruningEnabled: boolean;

  /** Allow a billable first-turn provider prewarm while the user is typing.
   * Warm-lane refreshes remain automatic and economics-gated regardless. */
  promptCacheColdPrewarmEnabled: boolean;

  /** Warm-cache refresh policy. `economic` only buys positive-EV refreshes;
   * `always` keeps eligible lanes armed; `off` disables unattended refresh. */
  promptCacheKeepaliveMode: 'economic' | 'always' | 'off';

  /** Turns whose tool outputs stay full before auto-stubbing kicks in. */
  contextKeepRecentTurns: number;

  /** Minimum tool-output size (chars) worth stubbing — tiny outputs are kept. */
  contextPruneMinChars: number;

  /** Give the agent a live context-usage report each turn so it can decide to prune/compact on its own. */
  contextSelfAwareness: boolean;

  /** Per-tool decision about how much of a tool result enters the AGENT's
   *  context. The transcript always keeps the full output. 'full' is the
   *  default; 'summary' compresses it with an auxiliary model call; 'hidden'
   *  gives the agent only the tool name, timestamp, size and archive id.
   *  A per-session override set by `manage_context` wins over this map. */
  toolContextPolicies: Record<string, import('./tool-context-policy').ToolContextMode>;

  /** Automatically compact after a completed turn reaches the safe context threshold. */
  autoCompactEnabled: boolean;

  /** Context-window percentage at which automatic compaction triggers. */
  autoCompactThreshold: number;

  /** Show complete reasoning blocks expanded in the chat feed by default. */
  reasoningExpandedByDefault: boolean;

  /** Persisted default source selection when both personal and project revisions exist. */
  skillCollisionChoices: Record<string, 'personal' | 'project'>;

  /**
   * Per-turn character budget for injected skill guidance. `null` (the default)
   * means no user-imposed limit: skill budgeting derives from the authenticated
   * model context window and whatever capacity the turn actually has left.
   * Set a number to cap it explicitly.
   */
  skillContextBudget: number | null;

  /** Composer approval preset. Planning is a separate per-session interaction mode. */
  permissionMode: 'yolo' | 'guarded' | 'edits' | 'ask' | 'custom';

  /** When true, approval thresholds (files/lines) are enforced before
   *  destructive tool calls. When false, the agent is unconstrained. */
  autonomyLimitsEnabled: boolean;

  /** Bash execution sandbox controls. 'auto' preserves the default behavior
   *  (sandbox plan/critic/worker execution, leave the direct manager
   *  unsandboxed). 'always' sandboxes every agent bash call. 'off' disables
   *  the sandbox entirely. The granular toggles only suppress checks while
   *  the sandbox is active — they never enable checks when the sandbox is off. */
  sandbox: SandboxSettings;

  /** Sub-agent (worker) approval policy.
   *  - 'manager' → workers inherit the chat permission preset exactly (default)
   *  - 'user'    → every worker tool action prompts the user before running
   *  - 'auto'    → workers run with no approval prompts (YOLO-equivalent) */
  subAgentApproval: 'manager' | 'user' | 'auto';

  /** How moving a chat's session to another computer is approved. `preset`
   *  moves without asking under Guarded and YOLO and asks under every stricter
   *  preset; `allow` never asks; `ask` asks in every preset, including YOLO. */
  sessionTransferApproval: 'preset' | 'ask' | 'allow';

  /** Tool names that always bypass approval prompts, regardless of
   *  permissionMode. Checked after the blocklist. Interaction tools
   *  (ask_user, ask_manager) are always allowed and don't need to be listed. */
  toolAllowlist: string[];
  /** Tool names that are always denied, regardless of permissionMode.
   *  Checked first — before any mode-based logic. Interaction tools
   *  (ask_user, ask_manager) cannot be blocked. */
  toolBlocklist: string[];

  /** Per-tier tool overrides so each permission preset can be customized
   *  independently. Keys are permissionMode values (ask, edits, guarded, yolo,
   *  custom). Each entry stores allow/block lists scoped to that tier, plus an
   *  explicit ask list so tools whose preset default is Allow can be forced to
   *  prompt. */
  toolPermissionsByTier?: Record<string, { allow: string[]; block: string[]; ask?: string[] }>;

  /** Bash base-command patterns that bypass the sandbox safety prompt.
   *  Populated when the user chooses "Allow and add to allowlist" in the
   *  safety-check dialog. Supports glob patterns (e.g. "git*"). */
  bashCommandAllowlist: string[];
  /** Bash base-command patterns that are always blocked without prompting.
   *  Populated when the user chooses "Block and add to blocklist" in the
   *  safety-check dialog. Supports glob patterns (e.g. "rm*"). */
  bashCommandBlocklist: string[];

  /** Timestamp of last update for synchronization */
  updatedAt?: number;
}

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

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  criticMode: 'auto',
  computerUse: defaultComputerUseSettings(),
  ruleEnforcementLevel: 'strict',
  agentExecutionMode: 'auto',
  workerCompletionNotification: 'per_agent',
  workerCompletionCount: 2,
  worktreeMode: 'auto',
  preferencesEnabled: true,
  allowExternalPaths: false,
  resumeInterruptedRuns: true,
  managerModelAccess: {},
  restrictDelegationToPools: false,
  managerNotes: {},
  fallbackChains: {},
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
  // Default to false for fresh installs. Existing koryphaios.json files that
  // explicitly set autoRunTools keep their value via the merge at the bottom
  // of loadAgentSettings ({ ...DEFAULT_AGENT_SETTINGS, ...userSettings }).
  // Only fresh installs (no existing config) get this safer default.
  autoRunTools: false,
  agentMemoryEnabled: true,
  agentCanUpdatePreferences: false,
  maxCriticIterations: 3,
  approvalThresholdFiles: 5,
  approvalThresholdLines: 100,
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
  permissionMode: 'guarded',
  autonomyLimitsEnabled: false,
  sandbox: { ...DEFAULT_SANDBOX_SETTINGS },
  subAgentApproval: 'manager',
  sessionTransferApproval: 'preset',
  toolAllowlist: [],
  toolBlocklist: [],
  toolPermissionsByTier: {},
  bashCommandAllowlist: [],
  bashCommandBlocklist: [],
};

// Helper to load koryphaios.json
function loadKoryphaiosConfig(projectRoot: string, strict = false): Record<string, unknown> {
  const configPath = join(resolveMemoryRoot(projectRoot), 'koryphaios.json');
  if (!existsSync(configPath)) return {};
  try {
    return JSON.parse(readFileSync(configPath, 'utf-8'));
  } catch (err: unknown) {
    if (strict) throw err;
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'Failed to parse koryphaios.json config',
    );
    return {};
  }
}

/**
 * Atomic write for koryphaios.json.
 * Writes to a temporary file then renames to avoid corruption during race conditions.
 */
function saveKoryphaiosConfig(projectRoot: string, config: Record<string, unknown>): void {
  const configPath = join(resolveMemoryRoot(projectRoot), 'koryphaios.json');
  const tempPath = `${configPath}.${process.pid}.tmp`;

  try {
    // Add global updatedAt
    config.updatedAt = Date.now();

    writeFileSync(tempPath, JSON.stringify(config, null, 2), 'utf-8');
    renameSync(tempPath, configPath);

    // Broadcast update via WebSocket broker
    wsBroker.publish('custom', {
      type: 'system.config_updated',
      payload: { source: 'agent-settings', updatedAt: config.updatedAt },
      timestamp: config.updatedAt as number,
      sessionId: 'global',
      agentId: 'system',
    });
  } catch (err) {
    serverLog.error({ err }, 'Failed to save koryphaios.json atomically');
    // Fallback to direct write if rename fails (e.g. cross-device)
    writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
  }
}

// ============================================================================
// Preferences.md Template
// ============================================================================

const PREFERENCES_TEMPLATE = `# Agent Preferences & Workflow

> This file defines your preferred workflow and standards.
> The AI will ALWAYS follow these preferences.
> The CRITIC will STRONGLY ENFORCE these rules.

## 🎯 Core Principles

### Code Quality Standards
- **Mandatory**: All code must have proper error handling
- **Mandatory**: No console.log in production code
- **Mandatory**: All functions must have JSDoc comments
- **Mandatory**: No any types in TypeScript
- **Mandatory**: 100% test coverage for critical paths

### Architecture Rules
- **Mandatory**: Follow existing folder structure
- **Mandatory**: Use dependency injection for services
- **Mandatory**: No circular dependencies
- **Mandatory**: Single responsibility principle

### Performance Requirements
- **Mandatory**: No N+1 queries
- **Mandatory**: Lazy load heavy components
- **Mandatory**: Optimize images before commit
- **Mandatory**: Bundle size < 500KB

## 🔄 Workflow Preferences

### Before Starting Work
1. Read the relevant memory files
2. Check for existing similar implementations
3. Review recent commits for patterns
4. Understand the testing strategy

### During Development
1. Write tests BEFORE implementation
2. Run linting and type checking frequently
3. Commit logical chunks with descriptive messages
4. Update documentation as you go

### Before Committing
1. All tests must pass
2. No lint errors
3. Type check passes
4. Self-review against these preferences
5. Update relevant memory files

### Code Review Checklist
- [ ] Follows project conventions
- [ ] Has appropriate error handling
- [ ] Includes tests
- [ ] Documentation updated
- [ ] No security vulnerabilities
- [ ] Performance considered

## 🚫 Forbidden Patterns

### Never Do This
- **CRITICAL**: Never commit secrets or API keys
- **CRITICAL**: Never disable security features
- **CRITICAL**: Never skip tests in CI
- **CRITICAL**: Never modify production data in migrations
- **CRITICAL**: Never use eval() or similar

### Avoid If Possible
- Global state mutations
- Deep nesting (>3 levels)
- Magic numbers (use constants)
- Copy-pasted code (extract to functions)

## ✅ Preferred Patterns

### Do This Instead
- Use early returns to reduce nesting
- Prefer const over let
- Use destructuring for cleaner code
- Extract complex logic to pure functions
- Use meaningful variable names

### Testing Approach
- Unit tests for business logic
- Integration tests for APIs
- E2E tests for critical user flows
- Property-based tests for complex algorithms

## 🎨 Style Preferences

### Naming Conventions
- PascalCase for components/classes
- camelCase for functions/variables
- SCREAMING_SNAKE_CASE for constants
- kebab-case for file names

### Code Organization
- Imports: external → internal → relative
- Group by: types → hooks → components → utils
- One export per file (prefer default)
- Co-locate tests with source files

## 🔍 Review Criteria

### Critic Will Block If:
- Security vulnerability detected
- Performance regression >10%
- Test coverage drops
- Type errors introduced
- Linting fails
- Documentation missing

### Critic Will Warn If:
- Code could be simplified
- Better alternative exists
- Edge case not handled
- Naming could be clearer

## 📝 Memory Management

### What to Remember
- User's preferred tech stack
- Common patterns used
- Frequent mistakes to avoid
- Project-specific conventions

### Update Triggers
- After significant refactoring
- When new patterns emerge
- After resolving complex bugs
- When workflow changes

## 🚨 Escalation Rules

### When to Ask for Help
- Unclear requirements
- Architectural decisions
- Security concerns
- Performance bottlenecks

### When to Override Preferences
- Emergency fixes (document why)
- Proven better approach
- Team consensus
- Security requirements

---
*This file is located at: .koryphaios/preferences.md*
*The AI MUST follow these preferences*
*The CRITIC MUST enforce these rules*
*Last updated: {timestamp}*
`;

// ============================================================================
// Settings Management
// ============================================================================

export function getPreferencesPath(projectRoot: string): string {
  return workflowPreferencesPath(projectRoot, 'project');
}

/**
 * Load agent settings from koryphaios.json
 * All settings live in the main config file - no separate file needed
 *
 * One-time loosening migration: configs that still carry the old aggressive
 * pruning defaults (keep 3 turns / stub at 600 chars) are bumped to the new
 * defaults in memory and persisted back. Values the user customized to
 * anything else are never touched.
 */
export const LEGACY_CONTEXT_KEEP_RECENT_TURNS = 3;
export const LEGACY_CONTEXT_PRUNE_MIN_CHARS = 600;

export function loadAgentSettings(projectRoot: string): AgentSettings {
  const config = loadKoryphaiosConfig(projectRoot);

  // agentSettings in koryphaios.json is the new source of truth
  const persistedSettings = config.agentSettings as Partial<AgentSettings> | undefined;
  const legacyPlanPermission =
    isPlainRecord(config.agentSettings) && config.agentSettings.permissionMode === 'plan';

  // Backward compatibility: enableCritic in koryphaios.json maps to criticGateEnabled
  const enableCritic = config.enableCritic as boolean | undefined;

  const criticMode = resolveCriticMode(
    persistedSettings,
    typeof enableCritic === 'boolean' ? (enableCritic ? 'always' : 'off') : 'auto',
  );
  const persistedPermissionMode =
    persistedSettings?.permissionMode === 'yolo' ||
    persistedSettings?.permissionMode === 'guarded' ||
    persistedSettings?.permissionMode === 'edits' ||
    persistedSettings?.permissionMode === 'ask' ||
    persistedSettings?.permissionMode === 'custom'
      ? persistedSettings.permissionMode
      : DEFAULT_AGENT_SETTINGS.permissionMode;
  const merged: AgentSettings = {
    ...DEFAULT_AGENT_SETTINGS,
    ...(enableCritic !== undefined && { criticGateEnabled: enableCritic }),
    ...persistedSettings,
    // `plan` was formerly persisted as a permission preset. Treat old files as
    // Guarded while planning is now selected through interactionMode.
    permissionMode: persistedPermissionMode,
    criticMode,
    criticGateEnabled: criticMode !== 'off',
    workerCompletionNotification:
      persistedSettings?.workerCompletionNotification === 'all_done' ||
      persistedSettings?.workerCompletionNotification === 'count'
        ? persistedSettings.workerCompletionNotification
        : 'per_agent',
    workerCompletionCount:
      typeof persistedSettings?.workerCompletionCount === 'number' &&
      Number.isInteger(persistedSettings.workerCompletionCount) &&
      persistedSettings.workerCompletionCount >= 1 &&
      persistedSettings.workerCompletionCount <= 50
        ? persistedSettings.workerCompletionCount
        : DEFAULT_AGENT_SETTINGS.workerCompletionCount,
    worktreeMode:
      persistedSettings?.worktreeMode === 'always' ||
      persistedSettings?.worktreeMode === 'never' ||
      persistedSettings?.worktreeMode === 'auto'
        ? persistedSettings.worktreeMode
        : // Legacy persisted boolean: on was the auto default, off meant never.
          (persistedSettings as { worktreeIsolation?: boolean } | undefined)?.worktreeIsolation ===
            false
          ? 'never'
          : 'auto',
    sandbox: mergeSandboxSettings(DEFAULT_AGENT_SETTINGS.sandbox, persistedSettings?.sandbox),
    fallbackChains: normalizeFallbackChainSettings(persistedSettings?.fallbackChains),
    computerUse: effectiveComputerPolicy(
      projectRoot,
      normalizeComputerUseSettings(persistedSettings?.computerUse),
    ),
  };

  // Legacy `agentMessaging` policy maps onto the per-tier matrix: 'off' blocks
  // every tier, 'approval-cross-project' asks everywhere, 'open' keeps the
  // defaults. Only applies when the new key was never saved.
  if (persistedSettings?.messagingPermissionsByTier === undefined) {
    const legacy = isPlainRecord(config.agentSettings)
      ? (config.agentSettings as Record<string, unknown>).agentMessaging
      : undefined;
    if (legacy === 'off' || legacy === 'approval-cross-project') {
      const level = legacy === 'off' ? ('block' as const) : ('ask' as const);
      merged.messagingPermissionsByTier = Object.fromEntries(
        (Object.keys(DEFAULT_MESSAGING_PERMISSIONS) as MessagingTierKey[]).map((tier) => [
          tier,
          { manager: level, subAgents: level },
        ]),
      );
    }
  }

  let migrated = legacyPlanPermission;
  if (persistedSettings?.contextKeepRecentTurns === LEGACY_CONTEXT_KEEP_RECENT_TURNS) {
    merged.contextKeepRecentTurns = DEFAULT_AGENT_SETTINGS.contextKeepRecentTurns;
    migrated = true;
  }
  if (persistedSettings?.contextPruneMinChars === LEGACY_CONTEXT_PRUNE_MIN_CHARS) {
    merged.contextPruneMinChars = DEFAULT_AGENT_SETTINGS.contextPruneMinChars;
    migrated = true;
  }
  if (migrated) {
    try {
      saveKoryphaiosConfig(projectRoot, {
        ...config,
        agentSettings: {
          ...(persistedSettings ?? {}),
          ...(legacyPlanPermission ? { permissionMode: merged.permissionMode } : {}),
          contextKeepRecentTurns: merged.contextKeepRecentTurns,
          contextPruneMinChars: merged.contextPruneMinChars,
        },
      });
    } catch {
      // Best-effort persistence only; the effective values above are already migrated.
    }
  }

  return merged;
}

/** Layer a chat's own approval/agent-mode/critic choices over the project
 *  defaults. Anything the chat never set stays on the project value, so the
 *  Settings drawer keeps working as the default for new chats. */
export function applySessionAgentOverrides(
  settings: AgentSettings,
  overrides: SessionAgentOverrides | undefined,
): AgentSettings {
  if (!overrides) return settings;
  const next: AgentSettings = { ...settings };
  if (overrides.permissionMode) next.permissionMode = overrides.permissionMode;
  if (overrides.agentExecutionMode) next.agentExecutionMode = overrides.agentExecutionMode;
  if (overrides.worktreeMode) {
    next.worktreeMode = overrides.worktreeMode;
  } else if (typeof overrides.worktreeIsolation === 'boolean') {
    next.worktreeMode = overrides.worktreeIsolation ? 'auto' : 'never';
  }
  if (typeof overrides.criticGateEnabled === 'boolean') {
    next.criticGateEnabled = overrides.criticGateEnabled;
  }
  next.criticMode = resolveCriticMode(overrides, resolveCriticMode(settings));
  next.criticGateEnabled = next.criticMode !== 'off';
  return next;
}

/**
 * Load project agent settings and layer this chat's overrides on top.
 *
 * Every turn-path caller that has a session id must use this instead of
 * `loadAgentSettings`, otherwise a chat's YOLO/critic/agent-mode choice leaks
 * into every other chat (or is ignored for the chat that set it).
 */
export function loadAgentSettingsForSession(
  projectRoot: string,
  sessionId?: string,
): AgentSettings {
  const settings = loadAgentSettings(projectRoot);
  if (!sessionId) return settings;
  return applySessionAgentOverrides(settings, getSessionAgentOverrides(sessionId));
}

/** Resolve explicit layers in increasing authority: global, workspace, session. */
export function resolveAgentSettingsLayers(
  globalSettings?: Partial<AgentSettings>,
  workspaceSettings?: Partial<AgentSettings>,
  sessionOverride?: Partial<AgentSettings>,
): AgentSettings {
  return {
    ...DEFAULT_AGENT_SETTINGS,
    ...globalSettings,
    ...workspaceSettings,
    ...sessionOverride,
    computerUse: [globalSettings, workspaceSettings, sessionOverride].reduce(
      (settings, layer) => mergeComputerUseSettings(settings, layer?.computerUse),
      defaultComputerUseSettings(),
    ),
    managerModelAccess: {
      ...DEFAULT_AGENT_SETTINGS.managerModelAccess,
      ...globalSettings?.managerModelAccess,
      ...workspaceSettings?.managerModelAccess,
      ...sessionOverride?.managerModelAccess,
    },
    managerNotes: {
      ...DEFAULT_AGENT_SETTINGS.managerNotes,
      ...globalSettings?.managerNotes,
      ...workspaceSettings?.managerNotes,
      ...sessionOverride?.managerNotes,
    },
    sandbox: mergeSandboxSettings(
      DEFAULT_AGENT_SETTINGS.sandbox,
      globalSettings?.sandbox,
      workspaceSettings?.sandbox,
      sessionOverride?.sandbox,
    ),
  };
}

/** Deep-merge sandbox settings so persisted configs missing new granular keys
 *  still receive defaults. Invalid `mode` values fall back to 'auto'. */
export function mergeSandboxSettings(
  base: SandboxSettings,
  ...layers: (SandboxSettings | Partial<SandboxSettings> | undefined)[]
): SandboxSettings {
  const merged: SandboxSettings = { ...base };
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    const candidate = layer as Partial<SandboxSettings>;
    if (candidate.mode === 'auto' || candidate.mode === 'always' || candidate.mode === 'off') {
      merged.mode = candidate.mode;
    }
    for (const key of [
      'commandWhitelist',
      'metacharacters',
      'pathConfinement',
      'network',
      'containerTools',
    ] as const) {
      if (typeof candidate[key] === 'boolean') {
        merged[key] = candidate[key] as boolean;
      }
    }
  }
  return merged;
}

export const SETTING_ENUMS: Partial<Record<keyof AgentSettings, readonly string[]>> = {
  criticMode: ['auto', 'always', 'off'],
  ruleEnforcementLevel: ['strict', 'moderate', 'lenient'],
  agentExecutionMode: ['auto', 'single', 'multi'],
  workerCompletionNotification: ['per_agent', 'count', 'all_done'],
  worktreeMode: ['auto', 'always', 'never'],
  gateStrictness: ['strict', 'advisory', 'off'],
  intentInterview: ['off', 'adaptive', 'deep'],
  goalPlanningDepth: ['minimal', 'adaptive', 'structured'],
  planApproval: ['always', 'material', 'never'],
  modelQualification: ['enforce', 'warn', 'off'],
  skillLearningMode: ['human-only', 'propose-then-verify', 'automatic'],
  localWebSearch: ['off', 'on', 'fallback'],
  promptCacheKeepaliveMode: ['economic', 'always', 'off'],
  permissionMode: ['yolo', 'guarded', 'edits', 'ask', 'custom'],
  subAgentApproval: ['manager', 'user', 'auto'],
  sessionTransferApproval: ['preset', 'ask', 'allow'],
};

export const SETTINGS_NUMERIC_RANGES: Partial<
  Record<keyof AgentSettings, { min: number; max: number }>
> = {
  workerCompletionCount: { min: 1, max: 50 },
  maxCriticIterations: { min: 1, max: 10 },
  approvalThresholdFiles: { min: 1, max: 10_000 },
  approvalThresholdLines: { min: 1, max: 1_000_000 },
  contextKeepRecentTurns: { min: 1, max: 100 },
  contextPruneMinChars: { min: 100, max: 1_000_000 },
  autoCompactThreshold: { min: 10, max: 99 },
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function boundedStringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0 && item.length <= 256)
        .slice(0, 200),
    ),
  ];
}

/** Strip unknown or ill-typed API fields rather than persisting arbitrary configuration. */
export function mergeAgentSettings(current: AgentSettings, patch: unknown): AgentSettings {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return current;
  const next = { ...current } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in DEFAULT_AGENT_SETTINGS) || key === 'updatedAt') continue;
    const typedKey = key as keyof AgentSettings;
    if (typedKey === 'computerUse') {
      next.computerUse = mergeComputerUseSettings(
        normalizeComputerUseSettings(next.computerUse),
        value,
      );
      continue;
    }
    // Deep-merge the nested sandbox object so partial patches keep defaults
    // for any granular toggle the client did not send.
    if (typedKey === 'sandbox' && value && typeof value === 'object' && !Array.isArray(value)) {
      next.sandbox = mergeSandboxSettings(
        (next.sandbox as SandboxSettings) ?? DEFAULT_AGENT_SETTINGS.sandbox,
        value as Partial<SandboxSettings>,
      );
      continue;
    }
    if (typedKey === 'fallbackChains') {
      next.fallbackChains = normalizeFallbackChainSettings(value);
      continue;
    }
    if (typedKey === 'managerModelAccess') {
      if (!isPlainRecord(value)) continue;
      const access: Record<string, string[]> = {};
      for (const [domain, models] of Object.entries(value).slice(0, 20)) {
        if (!/^[a-z][a-z0-9_-]{0,31}$/i.test(domain)) continue;
        const bounded = boundedStringList(models);
        if (bounded) access[domain] = bounded;
      }
      next.managerModelAccess = access;
      continue;
    }
    if (typedKey === 'managerNotes') {
      if (!isPlainRecord(value)) continue;
      const notes: Record<string, string> = {};
      let remaining = 60_000;
      for (const [domain, note] of Object.entries(value).slice(0, 20)) {
        if (!/^[a-z][a-z0-9_-]{0,31}$/i.test(domain) || typeof note !== 'string') continue;
        const bounded = note
          .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
          .slice(0, Math.min(20_000, remaining));
        notes[domain] = bounded;
        remaining -= bounded.length;
        if (remaining <= 0) break;
      }
      next.managerNotes = notes;
      continue;
    }
    if (typedKey === 'toolContextPolicies') {
      if (!isPlainRecord(value)) continue;
      const policies: Record<string, import('./tool-context-policy').ToolContextMode> = {};
      for (const [tool, mode] of Object.entries(value).slice(0, 500)) {
        const normalized = normalizeToolContextMode(mode);
        if (!tool || tool.length > 128 || !normalized) continue;
        // 'full' is the default; storing it would bloat every config file.
        if (normalized === 'full') continue;
        policies[tool] = normalized;
      }
      next.toolContextPolicies = policies;
      continue;
    }
    if (typedKey === 'skillCollisionChoices') {
      if (!isPlainRecord(value)) continue;
      next.skillCollisionChoices = Object.fromEntries(
        Object.entries(value)
          .filter(
            ([name, choice]) =>
              name.length > 0 &&
              name.length <= 128 &&
              (choice === 'personal' || choice === 'project'),
          )
          .slice(0, 200),
      );
      continue;
    }
    if (typedKey === 'skillContextBudget') {
      // `null` means "no user limit" and is a valid choice, not a rejected value.
      if (value === null) {
        next.skillContextBudget = null;
      } else if (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= MIN_SKILL_CONTEXT_BUDGET &&
        value <= 1_000_000
      ) {
        next.skillContextBudget = Math.floor(value);
      }
      continue;
    }
    if (typedKey === 'toolPermissionsByTier') {
      if (!isPlainRecord(value)) continue;
      const tierMap: Record<string, { allow: string[]; block: string[]; ask?: string[] }> = {};
      for (const [tier, entry] of Object.entries(value).slice(0, 20)) {
        if (!/^[a-z][a-z0-9_-]{0,31}$/i.test(tier)) continue;
        if (!isPlainRecord(entry)) continue;
        const allow = boundedStringList((entry as Record<string, unknown>).allow);
        const block = boundedStringList((entry as Record<string, unknown>).block);
        const ask = boundedStringList((entry as Record<string, unknown>).ask);
        tierMap[tier] = { allow: allow ?? [], block: block ?? [], ask: ask ?? [] };
      }
      next.toolPermissionsByTier = tierMap;
      continue;
    }
    if (typedKey === 'messagingPermissionsByTier') {
      if (!isPlainRecord(value)) continue;
      const tierMap: MessagingPermissionsByTier = {};
      for (const [tier, entry] of Object.entries(value).slice(0, 20)) {
        if (!(tier in DEFAULT_MESSAGING_PERMISSIONS) || !isPlainRecord(entry)) continue;
        const cell: { manager?: 'allow' | 'ask' | 'block'; subAgents?: 'allow' | 'ask' | 'block' } =
          {};
        for (const roleKey of ['manager', 'subAgents'] as const) {
          const level = (entry as Record<string, unknown>)[roleKey];
          if (level === 'allow' || level === 'ask' || level === 'block') cell[roleKey] = level;
        }
        if (cell.manager || cell.subAgents) tierMap[tier as MessagingTierKey] = cell;
      }
      next.messagingPermissionsByTier = tierMap;
      continue;
    }
    const allowed = SETTING_ENUMS[typedKey];
    if (allowed) {
      if (typeof value === 'string' && allowed.includes(value)) next[key] = value;
      continue;
    }
    const expected = DEFAULT_AGENT_SETTINGS[typedKey];
    // String arrays (toolAllowlist, toolBlocklist): validate each entry is a string.
    if (Array.isArray(expected)) {
      const bounded = boundedStringList(value);
      if (bounded) next[key] = bounded;
      continue;
    }
    const numericRange = SETTINGS_NUMERIC_RANGES[typedKey];
    if (numericRange) {
      if (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= numericRange.min &&
        value <= numericRange.max
      ) {
        next[key] = value;
      }
      continue;
    }
    if (typeof value === typeof expected) next[key] = value;
  }
  next.criticMode = resolveCriticMode(patch as Partial<AgentSettings>, resolveCriticMode(current));
  next.criticGateEnabled = next.criticMode !== 'off';
  return next as unknown as AgentSettings;
}

/** Update one notes group without materializing defaults, persisting a chat's
 * permission overrides, or overwriting unrelated user settings. */
export function saveManagerNote(
  projectRoot: string,
  group: string,
  expected: string,
  content: string,
): void {
  const config = loadKoryphaiosConfig(projectRoot, true);
  if (!isPlainRecord(config) || !isPlainRecord(config.agentSettings ?? {})) {
    throw new Error('Unreadable agent settings.');
  }
  const settings = (config.agentSettings ?? {}) as Partial<AgentSettings>;
  if (
    !isPlainRecord(settings.managerNotes ?? {}) ||
    (settings.managerNotes?.[group] ?? '') !== expected
  ) {
    throw new Error('Manager notes changed.');
  }
  const notes = { ...settings.managerNotes, [group]: content };
  if (!content) delete notes[group];
  const validated = mergeAgentSettings(DEFAULT_AGENT_SETTINGS, { managerNotes: notes });
  if (JSON.stringify(notes) !== JSON.stringify(validated.managerNotes)) {
    throw new Error('Manager note exceeds the allowed length.');
  }
  config.agentSettings = { ...settings, managerNotes: notes };
  saveKoryphaiosConfig(projectRoot, config);
}

/** A chat checkout/worktree resolves to its source project before reading
 * project guidance. Workspace memory roots may be shared by sibling projects;
 * that intentionally shared legacy note map must not become a write target
 * for an individual project's explicit role note. */
export function roleGuidanceProjectIdentity(projectRoot: string): string {
  return canonicalizePath(sessionSettingsRoot(projectRoot));
}

function readExactProjectConfig(root: string): {
  config: Record<string, unknown>;
  raw: string | null;
} {
  const path = join(root, 'koryphaios.json');
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error('Project config is not a regular file.');
    const raw = readFileSync(path, 'utf-8');
    const config: unknown = JSON.parse(raw);
    if (!isPlainRecord(config)) throw new Error('Unreadable project config.');
    return { config, raw };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { config: {}, raw: null };
    throw error;
  }
}

function roleGuidanceMaps(projectRoot: string) {
  const root = roleGuidanceProjectIdentity(projectRoot);
  const legacyConfig = loadKoryphaiosConfig(root, true);
  if (!isPlainRecord(legacyConfig) || !isPlainRecord(legacyConfig.agentSettings ?? {})) {
    throw new Error('Unreadable legacy agent settings.');
  }
  const legacy =
    (legacyConfig.agentSettings as Partial<AgentSettings> | undefined)?.managerNotes ?? {};
  const { config, raw } = readExactProjectConfig(root);
  const own = config.projectRoleGuidance ?? {};
  if (
    !isPlainRecord(legacy) ||
    Object.values(legacy).some((value) => typeof value !== 'string') ||
    !isPlainRecord(own) ||
    Object.values(own).some((value) => typeof value !== 'string')
  ) {
    throw new Error('Unreadable project role guidance.');
  }
  return {
    root,
    config,
    raw,
    legacy: legacy as Record<string, string>,
    own: own as Record<string, string>,
  };
}

/** Atomic write to the exact source project's conventional config, not the
 * resolved workspace memory root. Recheck the preimage and never fall back
 * to overwriting a redirected file or another project's config. */
function writeExactProjectGuidance(
  root: string,
  config: Record<string, unknown>,
  expectedRaw: string | null,
): void {
  const path = join(root, 'koryphaios.json');
  const temporary = join(root, `.kory-role-guidance-${randomUUID()}.tmp`);
  let created = false;
  try {
    writeFileSync(temporary, JSON.stringify(config, null, 2), {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    created = true;
    if (
      roleGuidanceProjectIdentity(root) !== root ||
      readExactProjectConfig(root).raw !== expectedRaw
    ) {
      throw new Error('Role guidance changed. Reload before saving.');
    }
    renameSync(temporary, path);
  } finally {
    if (created)
      try {
        rmSync(temporary, { force: true });
      } catch {
        /* Never write in place. */
      }
  }
}

/** Read only this project's effective note map, without migrations/defaults. */
export function loadRoleGuidanceNotes(projectRoot: string): Record<string, string> {
  const { legacy, own } = roleGuidanceMaps(projectRoot);
  return { ...legacy, ...own };
}

export function roleGuidanceInheritsWorkspace(projectRoot: string): boolean {
  const root = roleGuidanceProjectIdentity(projectRoot);
  return canonicalizePath(resolveMemoryRoot(root)) !== root;
}

/** Role editor updates exactly one role for exactly one canonical project.
 * Blank explicitly suppresses a fallback. The shared/legacy notes and all
 * unrelated existing settings remain untouched. */
export function saveRoleGuidanceNote(
  projectRoot: string,
  role: RoleGuidanceRole,
  expected: string,
  content: string,
): Record<string, string> {
  const { root, config, raw, legacy, own } = roleGuidanceMaps(projectRoot);
  const current = { ...legacy, ...own };
  if (roleGuidanceSource(current, role).text !== expected) {
    throw new Error('Role guidance changed. Reload before saving.');
  }
  const scoped = { ...own, [role]: content };
  const notes = { ...legacy, ...scoped };
  const validated = mergeAgentSettings(DEFAULT_AGENT_SETTINGS, { managerNotes: notes });
  if (JSON.stringify(notes) !== JSON.stringify(validated.managerNotes)) {
    throw new Error('Role guidance exceeds the allowed length or existing guidance is invalid.');
  }
  config.projectRoleGuidance = scoped;
  writeExactProjectGuidance(root, config, raw);
  return notes;
}

/**
 * Save agent settings to koryphaios.json
 * This edits the main config file directly
 */
export function saveAgentSettings(projectRoot: string, settings: AgentSettings): void {
  const config = loadKoryphaiosConfig(projectRoot);

  // Revalidate even direct callers and cancel pending approvals/native actions on policy edits.
  settings.computerUse = normalizeComputerUseSettings(settings.computerUse);
  const previousSettings = config.agentSettings as Partial<AgentSettings> | undefined;
  const previousComputer = normalizeComputerUseSettings(previousSettings?.computerUse);
  if (
    JSON.stringify(previousComputer) !== JSON.stringify(settings.computerUse) ||
    (previousSettings?.permissionMode ?? DEFAULT_AGENT_SETTINGS.permissionMode) !==
      settings.permissionMode
  )
    stopComputerUse();
  // Set updatedAt for the settings object
  settings.updatedAt = Date.now();

  // Update both for compatibility
  config.enableCritic = settings.criticMode !== 'off';
  config.agentSettings = settings;

  saveKoryphaiosConfig(projectRoot, config);
}

/**
 * Reset agent settings to defaults in koryphaios.json
 */
export function resetAgentSettings(projectRoot: string): AgentSettings {
  revokeComputerAuthority();
  const config = loadKoryphaiosConfig(projectRoot);
  const settings = {
    ...DEFAULT_AGENT_SETTINGS,
    computerUse: defaultComputerUseSettings(),
    updatedAt: Date.now(),
  };
  stopComputerUse();

  config.enableCritic = settings.criticMode !== 'off';
  config.agentSettings = settings;

  saveKoryphaiosConfig(projectRoot, config);
  return settings;
}

// ============================================================================
// Preferences.md Management
// ============================================================================

export function initializePreferences(projectRoot: string): {
  path: string;
  content: string;
  exists: boolean;
} {
  return initializeScopedWorkflowPreferences(projectRoot, 'project');
}

export function readPreferences(projectRoot: string): {
  path: string;
  content: string;
  exists: boolean;
} {
  return readScopedWorkflowPreferences(projectRoot, 'project')!;
}

export function writePreferences(projectRoot: string, content: string): void {
  writeScopedWorkflowPreferences(projectRoot, 'project', content);
}

/** Keep prior workspace-authored guidance as a distinct inherited tier.
 * New chat learning and existing project writes never update this tier. */
export function effectiveWorkflowPreferences(projectRoot: string): string {
  const workspace = readScopedWorkflowPreferences(projectRoot, 'workspace');
  const local = readPreferences(projectRoot);
  return [
    workspace?.exists && !isUnfilledMemoryTemplate(workspace.content)
      ? '## Workspace preferences\n' + workspace.content
      : '',
    local.exists && !isUnfilledMemoryTemplate(local.content)
      ? '## Project preferences\n' + local.content
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Persist only an explicit, bounded user request to remember a stable rule.
 * This is intentionally deterministic: ordinary conversational statements do
 * not silently become durable preferences. */
export function rememberExplicitPreference(
  projectRoot: string,
  userMessage: string,
): string | null {
  const normalized = userMessage.replace(/\s+/g, ' ').trim();
  const explicit =
    /\b(?:remember (?:that )?|this should be remembered:?\s*)(.+)$/i.exec(normalized)?.[1] ??
    /^(.+?)\s+(?:that'?s|is|are) something that should be remembered\b/i.exec(normalized)?.[1];
  if (!explicit) return null;
  const preference = explicit
    .trim()
    .replace(/[\u0000-\u001f]/g, ' ')
    .slice(0, 500);
  if (
    preference.length < 8 ||
    /(?:api[_ -]?key|password|secret|bearer\s+[a-z0-9._-]+)/i.test(preference)
  ) {
    return null;
  }
  const current = readPreferences(projectRoot);
  const bullet = `- ${preference}`;
  if (current.content.toLocaleLowerCase().includes(bullet.toLocaleLowerCase())) return preference;
  const base =
    current.exists && current.content.trim()
      ? current.content.trimEnd()
      : '# Koryphaios Preferences\n';
  const heading = /(?:^|\n)## Learned preferences\s*(?:\n|$)/i.test(base)
    ? ''
    : '\n\n## Learned preferences\n';
  writePreferences(projectRoot, `${base}${heading}\n${bullet}\n`);
  return preference;
}

// ============================================================================
// Rule Enforcement
// ============================================================================

export interface RuleEnforcementResult {
  passed: boolean;
  violations: RuleViolation[];
  warnings: RuleWarning[];
}

export interface RuleViolation {
  rule: string;
  severity: 'critical' | 'error' | 'warning';
  message: string;
  file?: string;
  line?: number;
}

export interface RuleWarning {
  rule: string;
  message: string;
  suggestion: string;
}

/**
 * Check if code complies with rules from preferences.md
 * This is called by the Critic agent
 */
export function enforceRules(
  code: string,
  filePath: string,
  preferences: string,
  enforcementLevel: AgentSettings['ruleEnforcementLevel'],
): RuleEnforcementResult {
  const violations: RuleViolation[] = [];
  const warnings: RuleWarning[] = [];

  // Parse preferences for forbidden patterns
  const forbiddenPatterns = extractForbiddenPatterns(preferences);
  const requiredPatterns = extractRequiredPatterns(preferences);

  // Check for forbidden patterns
  for (const pattern of forbiddenPatterns) {
    if (code.includes(pattern.pattern)) {
      if (pattern.critical || enforcementLevel === 'strict') {
        violations.push({
          rule: pattern.name,
          severity: pattern.critical ? 'critical' : 'error',
          message: pattern.message,
          file: filePath,
        });
      } else if (enforcementLevel === 'moderate') {
        warnings.push({
          rule: pattern.name,
          message: pattern.message,
          suggestion: pattern.suggestion || 'Remove this pattern',
        });
      }
    }
  }

  // Check for required patterns
  for (const pattern of requiredPatterns) {
    if (!pattern.check(code)) {
      if (enforcementLevel === 'strict') {
        violations.push({
          rule: pattern.name,
          severity: 'error',
          message: pattern.message,
          file: filePath,
        });
      } else {
        warnings.push({
          rule: pattern.name,
          message: pattern.message,
          suggestion: pattern.suggestion,
        });
      }
    }
  }

  return {
    passed: violations.length === 0,
    violations,
    warnings,
  };
}

interface Pattern {
  name: string;
  pattern: string;
  message: string;
  suggestion?: string;
  critical?: boolean;
}

interface RequiredPattern {
  name: string;
  check: (code: string) => boolean;
  message: string;
  suggestion: string;
}

function extractForbiddenPatterns(preferences: string): Pattern[] {
  const patterns: Pattern[] = [];

  // Extract "Never Do This" patterns using more robust multi-line matching
  const neverSectionMatch = preferences.match(
    /##+ 🚫 Forbidden Patterns[\s\S]*?### Never Do This([\s\S]*?)(?=###|##|$)/i,
  );
  if (neverSectionMatch && neverSectionMatch[1]) {
    const lines = neverSectionMatch[1].split('\n');
    for (const line of lines) {
      // Match both - **CRITICAL**: and - CRITICAL:
      const match = line.match(/-\s*(\*\*)?CRITICAL(\*\*)?:\s*(.+)/i);
      if (match) {
        const patternText = match[3].trim();
        patterns.push({
          name: 'Critical Rule',
          pattern: patternText.toLowerCase(),
          message: patternText,
          critical: true,
        });
      }
    }
  }

  // Default security patterns (always enforced)
  patterns.push(
    {
      name: 'No Secrets',
      pattern: 'apikey',
      message: 'Potential API key detected',
      critical: true,
    },
    { name: 'No Eval', pattern: 'eval(', message: 'eval() is dangerous', critical: true },
    {
      name: 'No Console',
      pattern: 'console.log',
      message: 'console.log should not be in production',
    },
  );

  return patterns;
}

function extractRequiredPatterns(preferences: string): RequiredPattern[] {
  const patterns: RequiredPattern[] = [];

  // Check for error handling requirement in preferences
  const hasErrorHandlingReq = /mandatory.*error handling/i.test(preferences);
  if (hasErrorHandlingReq) {
    patterns.push({
      name: 'Error Handling',
      check: (code) =>
        code.includes('try') ||
        code.includes('catch') ||
        code.includes('throw') ||
        code.includes('Error('),
      message: 'Code should have error handling as per preferences',
      suggestion: 'Add try/catch or error checks',
    });
  }

  // Check for JSDoc requirement in preferences
  const hasJSDocReq = /mandatory.*jsdoc/i.test(preferences);
  if (hasJSDocReq) {
    patterns.push({
      name: 'Documentation',
      check: (code) => !code.includes('function') || code.includes('/**'),
      message: 'Functions should have JSDoc comments as per preferences',
      suggestion: 'Add JSDoc documentation',
    });
  }

  // Check for "No any types" requirement in preferences
  const hasNoAnyReq = /mandatory.*no any types/i.test(preferences);
  if (hasNoAnyReq) {
    patterns.push({
      name: 'Type Safety',
      check: (code) => !code.includes(': any') && !code.includes('<any>'),
      message: "Avoid using 'any' types as per preferences",
      suggestion: 'Use specific types or unknown instead of any',
    });
  }

  return patterns;
}

// ============================================================================
// Critic Integration
// ============================================================================

export interface CriticReviewRequest {
  code: string;
  filePath: string;
  changeDescription: string;
  settings: AgentSettings;
  preferences: string;
  rules: string;
}

export interface CriticReviewResult {
  approved: boolean;
  canAutoFix: boolean;
  violations: RuleViolation[];
  warnings: RuleWarning[];
  suggestions: string[];
  requiredChanges: string[];
}

/**
 * Critic review function - strongly enforces rules
 */
export function criticReview(request: CriticReviewRequest): CriticReviewResult {
  const { code, filePath, settings, preferences, rules } = request;

  // Always enforce rules
  const ruleCheck = enforceRules(code, filePath, preferences, settings.ruleEnforcementLevel);

  const violations = ruleCheck.violations;
  const warnings = ruleCheck.warnings;
  const requiredChanges: string[] = [];

  // Critical violations always block
  const criticalViolations = violations.filter((v) => v.severity === 'critical');

  // In strict mode, all violations block
  const blockingViolations =
    settings.ruleEnforcementLevel === 'strict' ? violations : criticalViolations;

  // Generate required changes
  for (const violation of blockingViolations) {
    requiredChanges.push(`${violation.severity.toUpperCase()}: ${violation.message}`);
  }

  // Check preferences workflow
  if (settings.criticEnforcesPreferences && preferences) {
    const workflowCheck = checkWorkflowCompliance(code, preferences);
    if (!workflowCheck.compliant) {
      requiredChanges.push(...workflowCheck.issues);
    }
  }

  // Determine if can auto-fix
  const canAutoFix = violations.length === 0 && warnings.length > 0;

  // Auto-apply if safe and enabled
  const approved = settings.criticGateEnabled ? requiredChanges.length === 0 : true;

  return {
    approved,
    canAutoFix,
    violations,
    warnings,
    suggestions: warnings.map((w) => w.suggestion),
    requiredChanges,
  };
}

function checkWorkflowCompliance(
  code: string,
  preferences: string,
): { compliant: boolean; issues: string[] } {
  const issues: string[] = [];

  // Check if code follows "Write tests BEFORE implementation"
  if (preferences.includes('Write tests BEFORE implementation')) {
    const hasTest = code.includes('test(') || code.includes('it(') || code.includes('describe(');
    const hasImplementation =
      code.includes('function') || code.includes('const') || code.includes('class');

    if (hasImplementation && !hasTest) {
      issues.push('WORKFLOW: Tests should be written before implementation');
    }
  }

  return { compliant: issues.length === 0, issues };
}

// ============================================================================
// Agent Context Assembly
// ============================================================================

export function assembleAgentContext(
  projectRoot: string,
  settings: AgentSettings,
): {
  settings: AgentSettings;
  preferences: string;
  rules: string;
  enforcementMessage: string;
} {
  const prefs = settings.preferencesEnabled ? effectiveWorkflowPreferences(projectRoot) : '';

  const rulesPath = join(projectRoot, '.koryphaios/rules/rules.md');
  const rulesContent = existsSync(rulesPath) ? readFileSync(rulesPath, 'utf-8').toString() : '';

  const enforcementMessage = generateEnforcementMessage(settings);

  return {
    settings,
    preferences: prefs,
    rules: rulesContent,
    enforcementMessage,
  };
}

function generateEnforcementMessage(settings: AgentSettings): string {
  const messages = [
    '🚨 RULE ENFORCEMENT IS ACTIVE',
    '',
    'The following rules MUST be followed:',
    '1. ALL rules from .koryphaios/rules/rules.md are mandatory',
    '2. ALL preferences from preferences.md are mandatory',
  ];

  if (settings.criticGateEnabled) {
    messages.push(
      settings.criticMode === 'auto'
        ? '3. CRITIC AUTO asks the finishing manager or worker whether to invoke a Critic. Declining skips review. Accepting lets the agent choose an enabled Critic model, preferring a different model from the manager and builders.'
        : '3. CRITIC WILL REVIEW and may BLOCK violations',
    );
  }

  if (settings.criticEnforcesPreferences) {
    messages.push('4. CRITIC STRICTLY ENFORCES workflow preferences');
  }

  if (settings.ruleEnforcementLevel === 'strict') {
    messages.push('5. STRICT MODE: Any rule violation blocks the change');
  }

  if (settings.autonomyLimitsEnabled) {
    messages.push(
      `6. AUTONOMY LIMITS: Agent must ask before exceeding ${settings.approvalThresholdFiles} files or ${settings.approvalThresholdLines} lines`,
    );
  }

  messages.push('');
  messages.push('Before submitting changes:');
  messages.push('- Verify compliance with ALL rules');
  messages.push('- Check against preferences.md workflow');
  messages.push('- Ensure no forbidden patterns');
  messages.push('- Run all checks (lint, test, type)');

  return messages.join('\n');
}

// ============================================================================
// Stats
// ============================================================================

export function getAgentSettingsStats(projectRoot: string) {
  const settings = loadAgentSettings(projectRoot);
  const preferences = readPreferences(projectRoot);

  return {
    settings,
    preferences: {
      ...preferences,
      wordCount: preferences.content.split(/\s+/).length,
    },
    enforcementActive: true,
    criticActive: settings.criticGateEnabled,
    strictMode: settings.ruleEnforcementLevel === 'strict',
  };
}
