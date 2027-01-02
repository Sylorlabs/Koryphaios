import {
  resolveToolPermissionPolicy,
  type PermissionMode,
  type ToolPermissionPolicy,
} from '@koryphaios/shared';
export {
  resolveToolPermissionPolicy,
  decideToolPermission,
  READ_ONLY_TOOLS,
  FILE_EDIT_TOOLS,
  APPROVAL_UNLESS_YOLO_TOOLS,
  type PermissionMode,
  type ToolPermissionPolicy,
  type ToolPermissionDecision,
  type SessionTransferApproval,
} from '@koryphaios/shared';
import type { AgentSettings, SandboxSettings } from '../agent-settings';
import { DEFAULT_SANDBOX_SETTINGS } from '../agent-settings';
import { osSandboxOperational } from '../security/os-sandbox';
import { serverLog } from '../logger';

/** Kernel sandbox policy for delegated agents, from `workspace.sandbox`. */
export type WorkspaceSandboxMode = 'auto' | 'always' | 'off';

/** Effective sandbox flags handed to ToolContext. `isSandboxed` is the
 *  master switch; the granular flags only suppress checks while it is true. */
export interface ResolvedSandboxOptions {
  isSandboxed: boolean;
  commandWhitelist: boolean;
  metacharacters: boolean;
  pathConfinement: boolean;
  network: boolean;
  containerTools: boolean;
  /** True when sandboxing was requested but no engine can enforce it. The
   *  command still runs unconfined, so callers should report the turn as
   *  unverified rather than claiming isolation. */
  degraded: boolean;
}

let warnedSandboxUnavailable = false;

/** How much confinement a permission preset asks for.
 *
 *  The permission presets are the user's own statement about how much they want
to be asked, so they are also where confinement strictness belongs. Guarded is
the strict end: every agent shell is confined and the two settings that open
reach beyond the workspace, network and path escape, are forced closed. Yolo is
the permissive end: the user has said the run is unconstrained. Custom keeps
exactly the granular settings the user chose.
 *
 *  This never removes a capability the permission policy grants. Computer use
 *  is allowed by policy and its window allowance is added by
 *  `OsSandboxOptions.allowWindowCapture`, so a guarded session can still drive a
 *  window: strictness narrows reach, it does not contradict a grant. */
export type SandboxPosture = 'strict' | 'standard' | 'unconstrained';

export function sandboxPostureForPermissionMode(mode: PermissionMode | undefined): SandboxPosture {
  if (mode === 'guarded') return 'strict';
  if (mode === 'yolo') return 'unconstrained';
  return 'standard';
}

/** Resolve the effective sandbox flags for a tool execution context.
 *
 *  Confinement and approval used to be fully independent, and the granular
 *  `sandbox` settings still describe the standard posture. The permission preset
 *  now sets the end of the range: guarded forces confinement and closes network
 *  and path reach, yolo runs the shell unconfined because the user asked for an
 *  unconstrained run, and every other preset keeps the granular settings. The
 *  preset can only ever be outranked by `workspace.sandbox === 'always'`, which
 *  is the explicit request to confine even a yolo run.
 *
 *  `naturalSandboxed` is whether the execution path would normally be
 *  sandboxed (plan/critic/worker = true, direct manager = false). The
 *  configured `sandbox.mode` overrides this:
 *  - 'off'    → never sandbox (isSandboxed = false, granular flags inert),
 *               even under guarded, because the user turned it off explicitly
 *  - 'always' → sandbox every agent bash call
 *  - 'auto'   → guarded confines, yolo does not, everything else honors the
 *               natural per-path behavior
 *
 *  `workspaceSandbox` is the user's delegated-agent policy:
 *  - 'off'    → workers are never confined
 *  - 'always' → confinement is required; a command is refused if it cannot bind
 *  - 'auto'   → confine when a real engine is installed, and report the turn as
 *               degraded (not silently "isolated") when one is not
 *
 *  Granular toggles are taken from settings but only matter while sandboxed. */
export function resolveSandboxOptions(
  settings: Pick<AgentSettings, 'sandbox' | 'permissionMode'> | undefined,
  naturalSandboxed: boolean,
  workspaceSandbox: WorkspaceSandboxMode = 'auto',
): ResolvedSandboxOptions {
  const sandbox: SandboxSettings = settings?.sandbox ?? DEFAULT_SANDBOX_SETTINGS;
  const posture = sandboxPostureForPermissionMode(settings?.permissionMode);

  let requested: boolean;
  if (workspaceSandbox === 'always') requested = true;
  else if (workspaceSandbox === 'off') requested = false;
  else if (sandbox.mode === 'off') requested = false;
  else if (sandbox.mode === 'always') requested = true;
  else if (posture === 'unconstrained') requested = false;
  else if (posture === 'strict') requested = true;
  else requested = naturalSandboxed;

  // A workspace policy of 'always' is an explicit request for confinement and
  // outranks the preset in both directions; it is the only thing that confines
  // a yolo run.

  // 'always' keeps requesting confinement even without an engine; the bash tool
  // refuses those commands rather than running them unconfined.
  const degraded = requested && workspaceSandbox === 'auto' && !osSandboxOperational();
  const isSandboxed = requested && (workspaceSandbox === 'always' || !degraded);

  if (degraded && !warnedSandboxUnavailable) {
    warnedSandboxUnavailable = true;
    serverLog.warn(
      'No OS sandbox engine detected; delegated agents run without kernel confinement. ' +
        'Install bubblewrap on Linux, or set workspace.sandbox to "always" to refuse unconfined commands instead.',
    );
  }

  return {
    isSandboxed,
    commandWhitelist: sandbox.commandWhitelist,
    metacharacters: sandbox.metacharacters,
    pathConfinement: posture === 'strict' ? true : sandbox.pathConfinement,
    network: posture === 'strict' ? false : sandbox.network,
    containerTools: sandbox.containerTools,
    degraded,
  };
}

export type SubAgentApprovalMode = 'manager' | 'user' | 'auto';

/** Resolve the effective permission policy for a sub-agent (worker).
 *
 *  - 'manager' → inherit the chat preset exactly, so Guarded asks the user
 *                only for risky actions and YOLO does not ask (default)
 *  - 'user'    → use the dedicated sub-agent-user mode: reads and searches are
 *                free, but file edits, risky tools, and bash prompt the user
 *  - 'auto'    → force YOLO mode so workers run with no approval prompts
 *
 *  This governs approval only. Kernel confinement for workers is resolved
 *  separately by `resolveSubAgentSandboxOptions` and is independent of it.
 *
 *  The returned policy is what the worker's ToolContext should carry. */
export function resolveSubAgentPermissionPolicy(
  baseSettings: AgentSettings,
  subAgentApproval: SubAgentApprovalMode | undefined,
): ToolPermissionPolicy {
  const mode =
    subAgentApproval === 'user'
      ? 'sub-agent-user'
      : subAgentApproval === 'auto'
        ? 'yolo'
        : baseSettings.permissionMode;
  const parent = resolveToolPermissionPolicy(baseSettings, 'act');
  if (mode === baseSettings.permissionMode) return parent;
  const worker = resolveToolPermissionPolicy({ ...baseSettings, permissionMode: mode }, 'act');
  // Role overrides alter default prompting, never erase explicit restrictions
  // selected for the active chat. Explicit Ask remains meaningful in YOLO.
  return {
    ...worker,
    toolBlocklist: [...new Set([...worker.toolBlocklist, ...parent.toolBlocklist])],
    inheritedChatAsklist: [...parent.toolAsklist],
  };
}

/** Resolve the effective sandbox options for a sub-agent (worker).
 *
 *  The chat's durable approval preset decides confinement. YOLO is the user's
 *  explicit unconstrained choice for this chat, and it covers delegated
 *  workers exactly the way it covers the manager: `resolveSandboxOptions`
 *  maps the unconstrained posture to no kernel sandbox and the tool layer
 *  drops the workspace pin, so file tools and bash behave like the manager's.
 *  Every other preset keeps the worker confined to its workspace grant no
 *  matter how autonomous the run is.
 *
 *  `subAgentApproval` governs approval prompts only and does not affect
 *  confinement; it is accepted so callers can keep passing their resolved
 *  posture. */
export function resolveSubAgentSandboxOptions(
  baseSettings: AgentSettings,
  _subAgentApproval: SubAgentApprovalMode | undefined,
  naturalSandboxed: boolean,
  workspaceSandbox: WorkspaceSandboxMode = 'auto',
): ResolvedSandboxOptions {
  return resolveSandboxOptions(baseSettings, naturalSandboxed, workspaceSandbox);
}

export function bypassLocalRiskPrompts(policy: ToolPermissionPolicy | undefined): boolean {
  return (
    policy?.mode === 'yolo' || (policy?.mode === 'custom' && policy.confirmRiskyActions === false)
  );
}
