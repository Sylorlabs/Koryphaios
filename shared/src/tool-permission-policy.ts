import { NOTE_TOOL_DEFINITIONS } from './types/NoteTypes';

/** Pure host-preset decision shared by the actual host and settings preview.
 * It NEVER authorizes a tool call, replaces action/role/app/sandbox gates, or
 * grants operating-system permission. The execution pipeline remains authoritative. */
export type PermissionMode = 'yolo' | 'guarded' | 'edits' | 'ask' | 'custom' | 'sub-agent-user';
export type EditableToolTier = Exclude<PermissionMode, 'sub-agent-user'>;
export type SessionTransferApproval = 'preset' | 'ask' | 'allow';
export type ToolAccessChoice = 'preset' | 'allow' | 'ask' | 'block';
export type ToolTierOverrides = { allow: string[]; block: string[]; ask?: string[] };
export interface ToolApprovalSettings {
  permissionMode: PermissionMode;
  autoRunTools: boolean;
  autoApplySafeFixes: boolean;
  confirmRuleViolations: boolean;
  autonomyLimitsEnabled: boolean;
  approvalThresholdFiles: number;
  approvalThresholdLines: number;
  toolAllowlist?: string[];
  toolBlocklist?: string[];
  toolPermissionsByTier?: Record<string, ToolTierOverrides>;
  sessionTransferApproval?: SessionTransferApproval;
}
/** Project defaults that change grants, confinement, or tool/role authority.
 * A scoped agent/provider request may still update non-authority fields via
 * its existing route, but these fields require full-app mutation authority. */
const OWNER_POLICY_FIELDS = new Set([
  'permissionMode',
  'toolAllowlist',
  'toolBlocklist',
  'toolPermissionsByTier',
  'subAgentApproval',
  'sessionTransferApproval',
  'messagingPermissionsByTier',
  'computerUse',
  'sandbox',
  'allowExternalPaths',
  'worktreeMode',
  'bashCommandAllowlist',
  'bashCommandBlocklist',
  'autoRunTools',
  'autoApplySafeFixes',
  'confirmRuleViolations',
  'autonomyLimitsEnabled',
  'approvalThresholdFiles',
  'approvalThresholdLines',
  'managerModelAccess',
  'restrictDelegationToPools',
  'agentMemoryEnabled',
  'agentCanUpdatePreferences',
]);
export function touchesOwnerPermissionPolicy(patch: unknown): boolean {
  return (
    !!patch &&
    typeof patch === 'object' &&
    !Array.isArray(patch) &&
    Object.keys(patch).some((key) => OWNER_POLICY_FIELDS.has(key))
  );
}

export const EDITABLE_TOOL_TIERS: readonly EditableToolTier[] = [
  'guarded',
  'edits',
  'ask',
  'custom',
  'yolo',
];

export interface ToolPermissionPolicy {
  mode: PermissionMode;
  /** Interaction posture marker carried for follow-up dispatch. It has no
   *  enforcement meaning: Plan is a mode, not a permission setting. */
  interactionMode?: 'act' | 'plan';
  /** Host-enforced read-only execution for internal anchored contexts
   *  (response regeneration branches and fresh-conversation research turns).
   *  This is the only write denial the permission layer applies beyond the
   *  preset, and user-facing Plan mode never sets it. */
  hostReadOnly?: boolean;
  autoRunTools: boolean;
  autoApplySafeFixes: boolean;
  confirmRiskyActions: boolean;
  autonomyLimitsEnabled: boolean;
  approvalThresholdFiles: number;
  approvalThresholdLines: number;
  /** Tool names that always bypass approval (checked after blocklist). */
  toolAllowlist: string[];
  /** Tool names that are always denied (checked before everything else). */
  toolBlocklist: string[];
  /** Tool names that explicitly prompt, including when a mode default is Allow. */
  toolAsklist: string[];
  /** A worker approval override cannot erase the chat owner's explicit Ask.
   * Retained even when the worker chooses an automatic role. */
  inheritedChatAsklist?: string[];
  /** Approval rule for `transfer_session`; see SessionTransferApproval. */
  sessionTransferApproval?: SessionTransferApproval;
}

export type ToolPermissionDecision =
  | { action: 'allow'; reason: string }
  | { action: 'ask'; reason: string }
  | { action: 'deny'; reason: string };

// These tools only update conversation control-plane state. They never touch
// the workspace or external systems, so they remain available regardless of
// permission mode or an action-tool blocklist.
const ESSENTIAL_INTERACTION_TOOLS = new Set(['ask_user', 'suggest_next_step', 'ask_manager']);
const OPTIONAL_INTERACTION_TOOLS = new Set([
  'rename_session',
  // Switches Plan/agent mode within limits in kory/chat-mode.ts; never permissions.
  'set_chat_mode',
  // Creates a new chat from copied history. It never touches the workspace or the source.
  'fork_chat',
  'request_critic_review',
  // Only reshapes what this chat's agent sees; never touches the workspace.
  'manage_context',
  // Only reshapes what the feeder injects into this chat's system prompt;
  // never touches the workspace.
  'manage_skill_feeding',
]);

/**
 * Host read-only contexts restrict workspace mutation, not agent orchestration.
 *
 * Delegation and agent messaging schedule other agents; they do not write to
 * the workspace themselves, and each worker still runs under its own host
 * permission policy and worktree grant. Classifying them as write-capable made
 * read-only investigation silently unable to use subagents, even though
 * parallel investigation is exactly what those contexts benefit from.
 */
const COMPUTER_INPUT_TOOLS = new Set([
  'computer_click',
  'computer_double_click',
  'computer_move',
  'computer_drag',
  'computer_type',
  'computer_key',
  'computer_scroll',
  'computer_focus',
  'computer_place_window',
  'computer_sequence',
]);

const PLAN_MODE_ORCHESTRATION_TOOLS = new Set([
  'delegate_to_worker',
  'wait_for_agents',
  'manage_agents',
  'manage_review_agents',
  'send_agent_message',
  'request_manager_relay',
  'schedule_monitor',
]);

export const READ_ONLY_TOOLS = new Set([
  'describe_capabilities',
  'list_mcp_tools',
  'list_linked_devices',
  ...NOTE_TOOL_DEFINITIONS.filter((tool) => tool.category === 'read').map((tool) => tool.name),
  'git_inspect',
  'computer_status',
  'computer_list_apps',
  'computer_list_elements',
  'computer_observe',
  'computer_wait',
  'read_file',
  'grep',
  'glob',
  'ls',
  'diff',
  'web_search',
  'web_fetch',
  'view_image',
  'list_media_models',
  'fetch_context',
  'list_sessions',
  'list_agent_messages',
  'read_session',
  'read_session_events',
  'search_chats',
  'wait_for_chat',
  'read_terminal',
  'get_resource_budget',
  'get_model_pricing',
  'get_usage_summary',
  'load_skill_detail',
  'remind_of_skill',
  'list_notes',
  'search_notes',
  'read_note',
  'recall',
  'recall_notes',
  'retrieve_note_context',
  'render_note',
  'get_note_backlinks',
  'get_note_graph_summary',
  'get_note_properties',
  'query_note_base',
  'list_checklists',
  'read_checklist',
  'detect-errors',
  'analyze-error',
  'suggest-fixes',
]);

export const FILE_EDIT_TOOLS = new Set([
  'write_file',
  'edit_file',
  'batch_edit',
  'patch',
  'move_file',
]);

/** Tools the user always approves except in YOLO, whatever the preset's
 *  default for a generic non-read action would be. merge_chat_back writes the
 *  chat's work into the shared folder: in YOLO the merge runs without asking,
 *  in every other mode the user approves it first. Explicit block/ask/allow
 *  lists and host read-only contexts keep their existing precedence (checked
 *  earlier). */
export const APPROVAL_UNLESS_YOLO_TOOLS = new Set([
  'merge_chat_back',
  // Agent actions on OTHER chats. An agent never approves these itself: the
  // ask resolves through the user's approval channel.
  'create_chat',
  'send_to_chat',
  'interrupt_chat',
  'archive_chat',
]);

const APPROVAL_UNLESS_YOLO_REASONS: Record<string, string> = {
  merge_chat_back: "Merging this chat's copy back into the folder needs your approval",
  create_chat: 'Creating a chat for another agent needs your approval',
  send_to_chat: 'Sending a message into another chat needs your approval',
  interrupt_chat: 'Stopping another chat needs your approval',
  archive_chat: 'Archiving another chat needs your approval',
};

const RISKY_TOOLS = new Set([
  // Generic or externally effectful dispatch cannot be classified as routine
  // without inspecting a server/device/workflow-specific action, so Guarded
  // asks before it rather than treating the wrapper as a harmless local tool.
  'invoke_mcp_tool',
  'control_linked_device',
  'schedule_monitor',
  'start_workflow',
  'generate_video',
  'generate_image',
  'computer_click',
  'computer_double_click',
  'computer_move',
  'computer_drag',
  'computer_type',
  'computer_key',
  'computer_scroll',
  'computer_focus',
  'computer_place_window',
  'computer_sequence',
  'delete_file',
  'delete_note',
  'shell_manage',
  'commit_and_create_pr',
  'git_switch',
  'manage_mcp_server',
  'manage_settings',
  'manage_desktop_ui',
  'connect_custom_provider',
  'delete_checklist',
]);

export function resolveToolPermissionPolicy(
  settings: ToolApprovalSettings,
  interactionMode: 'act' | 'plan' = 'act',
  hostReadOnly = false,
): ToolPermissionPolicy {
  const mode = settings.permissionMode;
  const tierEntry = settings.toolPermissionsByTier?.[mode as string];
  const fallbackAllow = settings.toolAllowlist ?? [];
  const fallbackBlock = settings.toolBlocklist ?? [];
  return {
    mode,
    interactionMode,
    hostReadOnly,
    autoRunTools: settings.autoRunTools !== false,
    autoApplySafeFixes: settings.autoApplySafeFixes === true,
    confirmRiskyActions: settings.confirmRuleViolations !== false,
    autonomyLimitsEnabled: settings.autonomyLimitsEnabled === true,
    approvalThresholdFiles: settings.approvalThresholdFiles,
    approvalThresholdLines: settings.approvalThresholdLines,
    toolAllowlist: tierEntry?.allow ?? fallbackAllow,
    toolBlocklist: tierEntry?.block ?? fallbackBlock,
    toolAsklist: tierEntry?.ask ?? [],
    sessionTransferApproval: settings.sessionTransferApproval ?? 'preset',
  };
}

export function decideToolPermission(
  policy: ToolPermissionPolicy | undefined,
  toolName: string,
  change?: { fileCount: number; linesChanged: number },
  input?: Record<string, unknown>,
): ToolPermissionDecision {
  if (!policy || ESSENTIAL_INTERACTION_TOOLS.has(toolName)) {
    return { action: 'allow', reason: 'No host approval is required' };
  }

  // Blocklist takes absolute precedence — a blocked tool is never allowed,
  // regardless of permissionMode or allowlist membership.
  if (policy.toolBlocklist?.includes(toolName)) {
    return { action: 'deny', reason: `Tool '${toolName}' is blocked by the tool blocklist` };
  }

  // Mixed tools must never acquire a blanket read-only exemption. Only the
  // exact observation actions below can execute in anchored contexts.
  const settingsRead =
    (toolName === 'manage_desktop_ui' &&
      (input?.action === 'inspect' || input?.action === 'preview')) ||
    (toolName === 'manage_settings' && (input?.action === 'get' || input?.action === 'describe')) ||
    (toolName === 'manage_mcp_server' && (input?.action === 'list' || input?.action === 'search'));

  // Host-enforced read-only execution is reserved for internal anchored
  // contexts (regeneration branches and fresh-conversation research turns),
  // never for user-facing Plan mode: while one of those contexts is live,
  // nothing that can mutate the workspace may run, whatever the preset,
  // allowlist, or per-tier Ask/Allow lists say. Reads stay available so the
  // agent can investigate, and orchestration tools stay available because
  // delegating investigation is part of that work.
  if (
    policy.hostReadOnly === true &&
    !settingsRead &&
    !READ_ONLY_TOOLS.has(toolName) &&
    !OPTIONAL_INTERACTION_TOOLS.has(toolName) &&
    !PLAN_MODE_ORCHESTRATION_TOOLS.has(toolName)
  ) {
    return {
      action: 'deny',
      reason: 'Host read-only context blocked write-capable tool',
    };
  }

  if (policy.inheritedChatAsklist?.includes(toolName)) {
    return {
      action: 'ask',
      reason: 'This tool requires approval under the chat owner’s explicit rule',
    };
  }

  // Explicit Ask and Block are owner choices, not implicit defaults. A fresh
  // YOLO policy auto-allows ordinary actions, but never discards those choices.
  if (policy.toolAsklist?.includes(toolName)) {
    return { action: 'ask', reason: `Tool '${toolName}' is set to ask for approval` };
  }
  if (toolName === 'transfer_session' && policy.sessionTransferApproval === 'ask') {
    return {
      action: 'ask',
      reason: 'Moving a session to another computer needs your explicit approval',
    };
  }
  if (policy.mode === 'yolo') {
    return { action: 'allow', reason: 'YOLO default bypasses implicit local approval prompts' };
  }

  // Allowlist bypasses all mode-based approval prompts. A tool here always
  // runs without asking (but the sandbox/bash validator still applies).
  if (policy.toolAllowlist?.includes(toolName)) {
    return { action: 'allow', reason: `Tool '${toolName}' is on the tool allowlist` };
  }

  if (settingsRead) return { action: 'allow', reason: 'Read-only settings request' };
  if (toolName === 'manage_desktop_ui' && policy.mode === 'guarded' && input?.action === 'apply') {
    const patch = input.patch;
    // Treat new actions, provider identity, reset and undo as higher risk.
    // Unknown sections fail closed when the schema grows.
    if (
      patch &&
      typeof patch === 'object' &&
      !Array.isArray(patch) &&
      Object.keys(patch).every((key) => ['accent', 'composer', 'home', 'background'].includes(key))
    )
      return { action: 'allow', reason: 'Reversible desktop appearance change' };
  }

  // Moving a session between computers is its own decision, because it changes
  // which machine owns the work. The owner's rule: Guarded and YOLO move
  // without asking, every stricter preset asks first, and the setting can pin
  // either end for every preset below YOLO.
  if (toolName === 'transfer_session') {
    const approval = policy.sessionTransferApproval ?? 'preset';
    if (approval === 'allow') {
      return { action: 'allow', reason: 'Session transfers are set to run without approval' };
    }
    if (approval === 'ask') {
      return { action: 'ask', reason: 'Moving a session to another computer needs your approval' };
    }
    return policy.mode === 'guarded'
      ? {
          action: 'allow',
          reason: 'Guarded mode moves a session to a linked computer without asking',
        }
      : { action: 'ask', reason: 'Moving a session to another computer needs your approval' };
  }

  // Reading a shell's output is a per-use grant of the user's own terminal in
  // every prompting tier. An explicit allowlist entry or per-tier allow
  // (handled above) is the user's standing consent and wins.
  if (toolName === 'read_terminal') {
    return { action: 'ask', reason: "Reading this terminal's output needs your approval" };
  }

  // Chat organization is available in every mode, including Plan, without
  // granting file writes or bypassing explicit per-tool block/ask settings.
  if (OPTIONAL_INTERACTION_TOOLS.has(toolName)) {
    return {
      action: 'allow',
      reason: 'Routine conversation control does not require default approval',
    };
  }

  // In ordinary prompting tiers, computer input's separate policy determines action approvals.
  const readOnly = READ_ONLY_TOOLS.has(toolName) || COMPUTER_INPUT_TOOLS.has(toolName);
  const fileEdit = FILE_EDIT_TOOLS.has(toolName);
  const risky = RISKY_TOOLS.has(toolName);
  const exceedsAutonomyLimits = Boolean(
    change &&
    policy.autonomyLimitsEnabled &&
    (change.fileCount > policy.approvalThresholdFiles ||
      change.linesChanged > policy.approvalThresholdLines),
  );

  if (APPROVAL_UNLESS_YOLO_TOOLS.has(toolName)) {
    return {
      action: 'ask',
      reason: APPROVAL_UNLESS_YOLO_REASONS[toolName] ?? 'This action needs your approval',
    };
  }
  if (policy.mode === 'sub-agent-user') {
    // Sub-agent "I decide" mode: reads and searches are free, everything that
    // can mutate state (file edits, risky tools, bash, etc.) prompts the user.
    return readOnly
      ? { action: 'allow', reason: 'Read-only action allowed for sub-agent' }
      : { action: 'ask', reason: 'Sub-agent user mode requires approval for mutating actions' };
  }
  if (policy.mode === 'ask') {
    return readOnly
      ? { action: 'allow', reason: 'Read-only action in Ask mode' }
      : { action: 'ask', reason: 'Ask mode requires approval for mutating actions' };
  }
  if (policy.mode === 'edits') {
    return readOnly || fileEdit
      ? {
          action: 'allow',
          reason: fileEdit ? 'Accept Edits allows file changes' : 'Read-only action',
        }
      : { action: 'ask', reason: 'Accept Edits requires approval for non-file actions' };
  }
  if (policy.mode === 'guarded') {
    if (fileEdit) {
      return { action: 'allow', reason: 'Guarded mode allows all file edits' };
    }
    return risky || exceedsAutonomyLimits
      ? { action: 'ask', reason: 'Guarded mode requires approval for risky actions' }
      : { action: 'allow', reason: 'Routine action in Guarded mode' };
  }

  // Custom: every visible switch participates in the host decision.
  if ((risky || exceedsAutonomyLimits) && policy.confirmRiskyActions) {
    return { action: 'ask', reason: 'Custom policy asks before risky actions' };
  }
  if (fileEdit) {
    return policy.autoApplySafeFixes
      ? { action: 'allow', reason: 'Custom policy allows safe file edits' }
      : { action: 'ask', reason: 'Custom policy asks before file edits' };
  }
  if (!policy.autoRunTools) {
    return { action: 'ask', reason: 'Custom policy asks before routine tools' };
  }
  return { action: 'allow', reason: 'Custom policy allows this action' };
}

/** Preserve the exact effective legacy overrides on the first edit. Existing
 * tier entries are independent; neither mutation nor reset touches legacy lists. */
export function toolTierSnapshot(settings: ToolApprovalSettings, tier: EditableToolTier) {
  const entry = settings.toolPermissionsByTier?.[tier];
  return {
    explicit: entry !== undefined,
    allow: [...(entry?.allow ?? settings.toolAllowlist ?? [])],
    block: [...(entry?.block ?? settings.toolBlocklist ?? [])],
    ask: [...(entry?.ask ?? [])],
  };
}
export type ToolTierSnapshot = ReturnType<typeof toolTierSnapshot>;

export function editToolTier(
  settings: ToolApprovalSettings,
  tier: EditableToolTier,
  tool: string,
  choice: ToolAccessChoice,
): Record<string, ToolTierOverrides> {
  if (ESSENTIAL_INTERACTION_TOOLS.has(tool))
    throw new Error('Essential approval and coordination tools cannot be overridden.');
  const old = toolTierSnapshot(settings, tier);
  const allow = old.allow.filter((name) => name !== tool);
  const block = old.block.filter((name) => name !== tool);
  const ask = old.ask.filter((name) => name !== tool);
  if (choice === 'allow') allow.push(tool);
  else if (choice === 'block') block.push(tool);
  else if (choice === 'ask') ask.push(tool);
  return { ...settings.toolPermissionsByTier, [tier]: { allow, block, ask } };
}
export function resetToolTier(
  settings: ToolApprovalSettings,
  tier: EditableToolTier,
): Record<string, ToolTierOverrides> {
  const next = { ...settings.toolPermissionsByTier };
  delete next[tier];
  return next;
}

const MIXED_ACTION_TOOLS = new Set(['manage_desktop_ui', 'manage_settings', 'manage_mcp_server']);
/** Settings table shows actual host preset default, not the separate action
 * grants. Mixed tools cannot be summarized as a blanket Allow/Ask. */
export function previewToolTier(
  settings: ToolApprovalSettings,
  tier: EditableToolTier,
  tool: string,
) {
  const snapshot = toolTierSnapshot(settings, tier);
  const essential = ESSENTIAL_INTERACTION_TOOLS.has(tool);
  const choice: ToolAccessChoice = essential
    ? 'preset'
    : snapshot.block.includes(tool)
      ? 'block'
      : snapshot.ask.includes(tool)
        ? 'ask'
        : snapshot.allow.includes(tool)
          ? 'allow'
          : 'preset';
  const policy = resolveToolPermissionPolicy({ ...settings, permissionMode: tier });
  const decision = decideToolPermission(policy, tool);
  const actionSpecific = choice === 'preset' && tier !== 'yolo' && MIXED_ACTION_TOOLS.has(tool);
  return {
    choice,
    essential,
    actionSpecific,
    inheritedOverride: !snapshot.explicit && choice !== 'preset',
    effective: actionSpecific ? ('action-specific' as const) : decision.action,
    reason: actionSpecific
      ? 'Read-only inspection and permitted reversible changes follow the action-specific host policy; other changes may need approval.'
      : decision.reason,
  };
}
