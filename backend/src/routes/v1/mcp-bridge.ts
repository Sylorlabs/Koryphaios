// MCP bridge + hooks bridge API routes.
//
// These endpoints let the Kory MCP bridge server (kory-mcp-bridge.ts) and the
// CLI lifecycle hooks (devin/claude/antigravity) proxy tool calls and permission
// decisions back into Koryphaios's ToolRegistry + permission system.
//
// Routes:
//   POST /api/v1/mcp-bridge/catalog  — authenticated role-filtered ToolRegistry metadata
//   POST /api/v1/mcp-bridge/execute  — execute a Kory tool by name
//   POST /api/v1/mcp-bridge/hooks/pre-tool   — PreToolUse hook → approve/block/rewrite
//   POST /api/v1/mcp-bridge/hooks/post-tool  — PostToolUse hook → log + inject context
//   POST /api/v1/mcp-bridge/hooks/permission — PermissionRequest hook → approve/block
//   POST /api/v1/mcp-bridge/hooks/prompt-submit — UserPromptSubmit hook → inject context
//   POST /api/v1/mcp-bridge/hooks/stop       — end a CLI turn; never verifies a Goal
//   POST /api/v1/mcp-bridge/hooks/session-start — SessionStart hook → register
//   POST /api/v1/mcp-bridge/hooks/session-end   — SessionEnd hook → flush

import { NEXT_STEP_TOOL } from '@koryphaios/shared';
import { takeBridgeProjectNotice } from '../../kory/services/agent-mail-service';
import { forkChatCoordinated } from '../../services/session-fork-coordinator';
import { Elysia, t } from 'elysia';
import { mcpProjectScope } from '../../mcp/project-scope';
import { ensureProjectMcpServers } from '../../mcp/server-service';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { sessionWorkspaceOwnership } from '../../kory/session-workspace';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import { localAuth } from '../../auth/local-auth';
import { getContext } from '../../context';
import { providerLog, serverLog } from '../../logger';
import type { ToolContext } from '../../tools/registry';
import { waitForToolApproval } from '../../tools/approval-queue';
import { loadAgentSettingsForSession } from '../../agent-settings';
import { shouldExposeWebSearchTool } from '../../providers/cli-research';
import { withSessionProviderExecutionScope } from '../../providers/execution-scope';
import { cliPrivateTmpRootsFor } from '../../collaboration/sandbox-runner';
import {
  decideToolPermission,
  resolveSubAgentPermissionPolicy,
  resolveToolPermissionPolicy,
  resolveSandboxOptions,
} from '../../tools/permission-policy';
import {
  checkNoteToolPermission,
  filterToolDefsForNotesPermissions,
  formatNoteToolApprovalSummary,
} from '../../notes/notes-settings';
import { isLocalExecutionTarget, isNoteToolName } from '@koryphaios/shared';
import {
  AuthenticationError,
  AuthorizationError,
  ConflictError,
  SessionNotFoundError,
  ValidationError,
} from '../../errors/types';
import {
  auxiliaryBridgeSessionParent,
  verifySignedBridgeRequest,
  type BridgeGrantAudience,
  type VerifiedBridgeGrant,
} from '../../providers/bridge-grant';
import type { SessionToken } from '../../auth/local-auth';
import { safeProviderDiagnostic } from '../../providers/provider-diagnostics';
import { redactSecretsInText } from '../../security';
import {
  antigravityNativeToolEquivalent,
  antigravityNativeToolRedirectReason,
  isAntigravityInternalReadPath,
} from '../../providers/antigravity-permissions';
import { canonicalizePath, isContainedBy } from '../../runtime/platform';
import { setRequestIdleTimeout } from '../../runtime/request-idle-timeout';
import { BRIDGE_EXECUTE_TIMEOUT_MS } from '../../providers/freebuff-bridge-timeouts';

/** Denial text a CLI harness can act on: names the managed-call spelling that
 *  reaches the kory server. Unknown providers get the generic phrasing. */
function nativeToolRedirectReason(nativeTool: string, koryTool: string, provider?: string): string {
  const n = JSON.stringify(nativeTool);
  const k = JSON.stringify(koryTool);
  if (provider === 'antigravity') return antigravityNativeToolRedirectReason(nativeTool, koryTool);
  if (provider === 'devin')
    return (
      `Native tool ${n} is denied and must not be retried. Call mcp_call_tool with ` +
      `server_name="kory", tool_name=${k}, and arguments containing the equivalent operation. ` +
      'Koryphaios owns host tool execution and permission checks.'
    );
  if (provider === 'claude')
    return (
      `Native tool ${n} is disabled and must not be retried. Call the kory MCP tool ${k} ` +
      `(exposed to you as mcp__kory__${koryTool}) with the equivalent arguments. ` +
      'Koryphaios owns host tool execution and permission checks.'
    );
  return (
    `Native tool ${n} is denied and must not be retried. Call the ${k} tool on the kory ` +
    'MCP server with the equivalent arguments. ' +
    'Koryphaios owns host tool execution and permission checks.'
  );
}

const NATIVE_TO_KORY: Record<string, string> = {
  read: 'kory__read_file',
  edit: 'kory__edit_file',
  write: 'kory__write_file',
  exec: 'kory__bash',
  Read: 'kory__read_file',
  Edit: 'kory__edit_file',
  Write: 'kory__write_file',
  MultiEdit: 'kory__batch_edit',
  Bash: 'kory__bash',
  Glob: 'kory__glob',
  Grep: 'kory__grep',
  LS: 'kory__ls',
  WebFetch: 'kory__web_fetch',
  WebSearch: 'kory__web_search',
  codex_command: 'kory__bash',
  antigravity_exec: 'kory__bash',
  cursor_tool: 'kory__bash',
  // Devin's hook-visible names are lowercase (`exec`, `glob`, `grep`, …).
  bash: 'kory__bash',
  ls: 'kory__ls',
  glob: 'kory__glob',
  grep: 'kory__grep',
  find_file_by_name: 'kory__glob',
  multi_edit: 'kory__batch_edit',
  apply_patch: 'kory__edit_file',
  patch: 'kory__edit_file',
  webfetch: 'kory__web_fetch',
  web_fetch: 'kory__web_fetch',
  web_search: 'kory__web_search',
  read_page_content: 'kory__web_fetch',
  // Native question tools would either prompt on a headless terminal or leak
  // the conversation outside the session transcript. All spellings route to
  // the bridge question tool, which surfaces in the chat UI.
  ask_user_question: 'kory__ask_user',
  AskUserQuestion: 'kory__ask_user',
  askuserquestion: 'kory__ask_user',
  request_user_input: 'kory__ask_user',
};

/** Native tools that only mutate the CLI's own bookkeeping and therefore carry
 *  no host authority. Everything else must route through a `kory__` tool. */
const SAFE_NATIVE_CONTROL_TOOLS = new Set([
  'finish',
  'manage_task',
  'todo_write',
  'todowrite',
  'update_plan',
  'generate_image',
  'generateimage',
  'image_gen',
  // Devin bookkeeping: plan-mode exit plus MCP catalog discovery calls the
  // model legitimately makes to learn the kory__ tool names.
  'exit_plan_mode',
  'mcp_list_tools',
  'mcp_list_servers',
]);

/** Native read-only inspection tools whose worst case is observing bytes the
 *  managed turn already produced. Writes, shell and everything else fall
 *  through to the default-deny pipeline. */
const PRIVATE_TMP_NATIVE_READ_TOOLS = new Set(['read', 'grep', 'glob', 'ls']);

/**
 * Approve a native read of the CLI turn's own private temporary output.
 *
 * CLI harnesses spill oversized tool output into a per-turn private temp
 * directory (for example `devin-overflows-<pid>`) and then hand the model a
 * path it is expected to inspect. That content was produced by the managed
 * tool pipeline itself, so reading it back carries no new authority — but only
 * the exact canonical file inside a registered private root qualifies: a
 * symlink that escapes the jail, a relative spelling, a mismatched pair of
 * path arguments, or anything outside every registered root falls through to
 * the normal decision pipeline.
 */
export function privateTmpNativeReadDecision(
  toolName: string,
  toolInput: Record<string, unknown> = {},
  privateTmpRoots: readonly string[] = [],
): { decision: 'approve'; reason: string } | null {
  if (!PRIVATE_TMP_NATIVE_READ_TOOLS.has(toolName.toLowerCase())) return null;
  if (privateTmpRoots.length === 0) return null;
  const spelled = [toolInput.file_path, toolInput.path]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .filter((value, index, all) => all.indexOf(value) === index);
  if (spelled.length !== 1) return null;
  const target = spelled[0]!;
  if (!isAbsolute(target)) return null;
  let canonicalTarget: string;
  try {
    canonicalTarget = canonicalizePath(target);
  } catch {
    return null;
  }
  for (const root of privateTmpRoots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = canonicalizePath(root);
    } catch {
      continue;
    }
    if (isContainedBy(canonicalRoot, canonicalTarget)) {
      return {
        decision: 'approve',
        reason:
          'Native read of the CLI turn private temp output; content originated from managed tools.',
      };
    }
  }
  return null;
}

export function managedNativeToolDecision(
  toolName: string,
  toolInput: Record<string, unknown> = {},
  provider?: string,
):
  | { decision: 'approve'; reason: string }
  | { decision: 'block'; reason: string; koryEquivalent?: string } {
  const name = toolName.toLowerCase();
  // Devin names its MCP dispatch tool `mcp_call_tool` and — unlike agy — also
  // exposes each configured server's tools as `mcp__<server>__<tool>` names.
  // Either spelling is only legitimate when it reaches the kory server: that
  // bridge holds the signed grant and enforces session, role and permission
  // policy per call, so the hook can approve it. Any other MCP server would
  // bypass the role-scoped catalog entirely.
  if (name === 'call_mcp_tool' || name === 'mcp_call_tool') {
    const server = toolInput.ServerName ?? toolInput.serverName ?? toolInput.server_name;
    const tool = toolInput.ToolName ?? toolInput.toolName ?? toolInput.tool_name;
    if (server === 'kory' && typeof tool === 'string' && /^kory__[a-z][a-z0-9_-]*$/.test(tool))
      return {
        decision: 'approve',
        reason:
          'Kory MCP dispatch; the signed bridge enforces tool role, session and permission policy.',
      };
    return {
      decision: 'block',
      reason: 'Managed MCP calls must target a kory__ tool on the kory server.',
    };
  }
  // Direct namespaced MCP calls (Devin emits `mcp__kory__kory__read_file`,
  // i.e. `mcp__` + server + `__` + tool). Only the kory server is a managed
  // surface — the signed stdio bridge does the real authorization — so approve
  // that namespace and refuse every other server's namespaced tools.
  if (name.startsWith('mcp__kory__'))
    return {
      decision: 'approve',
      reason:
        'Kory MCP dispatch; the signed bridge enforces tool role, session and permission policy.',
    };
  if (name.startsWith('mcp__'))
    return {
      decision: 'block',
      reason: 'Managed MCP calls must target a kory__ tool on the kory server.',
    };
  // Devin's scope-escalation tool would let the child grant itself host access
  // Koryphaios never issued; scope is fixed by the turn's jail/workspace.
  if (name === 'request_scope')
    return {
      decision: 'block',
      reason:
        'Scope escalation is owned by Koryphaios. The managed turn already runs with the granted workspace scope.',
    };
  if (
    (name === 'view_file' || name === 'read_file') &&
    isAntigravityInternalReadPath(
      toolInput.AbsolutePath ??
        toolInput.absolute_path ??
        toolInput.Path ??
        toolInput.path ??
        toolInput.file_path,
    )
  ) {
    return {
      decision: 'approve',
      reason: 'Antigravity internal MCP schema and brain artifact inspection',
    };
  }
  // agy names its tools after the step type (`run_command`, `view_file`, …), so
  // its catalog is resolved from its own map rather than the Claude-style
  // spellings below. A missed name still lands on the default-deny tail.
  const antigravity = antigravityNativeToolEquivalent(toolName);
  if (antigravity.kind === 'safe') {
    return { decision: 'approve', reason: 'Provider-local bookkeeping only' };
  }
  if (antigravity.kind === 'delegate') {
    return {
      decision: 'block',
      reason: 'Use kory__delegate_to_worker; Koryphaios owns orchestration.',
    };
  }
  if (antigravity.kind === 'kory') {
    return {
      decision: 'block',
      koryEquivalent: antigravity.kory,
      reason: nativeToolRedirectReason(toolName, antigravity.kory, provider),
    };
  }
  const koryEquivalent = NATIVE_TO_KORY[toolName] ?? NATIVE_TO_KORY[name];
  if (koryEquivalent)
    return {
      decision: 'block',
      koryEquivalent,
      reason: nativeToolRedirectReason(toolName, koryEquivalent, provider),
    };
  if (
    toolName === 'run_subagent' ||
    toolName === 'read_subagent' ||
    toolName === 'Task' ||
    toolName === 'Agent' ||
    name === 'task' ||
    name === 'spawn'
  )
    return {
      decision: 'block',
      reason: 'Use kory__delegate_to_worker; Koryphaios owns orchestration.',
    };
  // Devin's `skill` tool only loads instruction text, here the manifests Kory
  // mirrored into the managed home. Anything a skill then asks for is still
  // gated by this same hook.
  if (provider === 'devin' && name === 'skill')
    return { decision: 'approve', reason: 'Skill instructions only' };
  if (SAFE_NATIVE_CONTROL_TOOLS.has(name))
    return { decision: 'approve', reason: 'Provider-local bookkeeping only' };
  return {
    decision: 'block',
    reason: `Unknown native tool ${toolName} is blocked in managed mode. Use a kory__ MCP tool.`,
  };
}

type BridgeRouteAuth =
  { kind: 'signed'; grant: VerifiedBridgeGrant } | { kind: 'local'; session: SessionToken };

function authenticateBridgeRoute(
  request: Request,
  set: { status?: number | string },
  body: unknown,
  audience: BridgeGrantAudience,
): BridgeRouteAuth | null {
  const grant = verifySignedBridgeRequest(
    request.headers,
    audience,
    request.method,
    new URL(request.url).pathname,
    body,
  );
  if (grant) return { kind: 'signed', grant };
  const session = requireLocalRouteAuth(request, set);
  return session ? { kind: 'local', session } : null;
}

function scopedCliRole(auth: BridgeRouteAuth, sessionId: string): string | null {
  if (auth.kind === 'signed') {
    return auth.grant.sessionId === sessionId ? auth.grant.role : null;
  }
  const prefix = `mcp:${sessionId}:`;
  return (
    auth.session.permissions
      .find((permission) => permission.startsWith(prefix))
      ?.slice(prefix.length) ?? (auth.session.permissions.includes('*') ? 'manager' : null)
  );
}

function hasBridgeRole(auth: BridgeRouteAuth, sessionId: string, role: string): boolean {
  if (auth.kind === 'signed') {
    return auth.grant.sessionId === sessionId && auth.grant.role === role;
  }
  return localAuth.hasPermission(auth.session, `mcp:${sessionId}:${role}`);
}

function requireLocalMcpTarget(auth: BridgeRouteAuth, target: unknown): void {
  const backendId = process.env.KORY_BACKEND_ID?.trim() || 'local';
  // Signed bridge grants are minted by this backend and are the only current
  // MCP transport. Requiring the target on that path prevents a caller from
  // turning a local ToolRegistry grant into an implied linked/remote transport.
  if (target === undefined && auth.kind === 'signed')
    throw new ValidationError('A local MCP execution target is required');
  if (target !== undefined && !isLocalExecutionTarget(target, backendId))
    throw new AuthorizationError('MCP bridge only accepts this backend as a local target');
}

async function requireActiveBridgeSession(sessionId: string) {
  const { sessions } = getContext();
  const session = await sessions.getActive(sessionId);
  if (session) return session;
  if (await sessions.get(sessionId)) {
    throw new ConflictError('Recover this archived chat before using its CLI bridge.');
  }
  throw new SessionNotFoundError(sessionId);
}

export const mcpBridgeRoutes = new Elysia({ prefix: '/api/v1/mcp-bridge' })

  // ── Authoritative tool catalog (called by the MCP bridge server) ──
  .post(
    '/catalog',
    async ({ request, body, set }) => {
      const auth = authenticateBridgeRoute(request, set, body, 'mcp');
      if (!auth) throw new AuthenticationError('Unauthorized');
      const { sessionId, role, target } = body as {
        sessionId: string;
        role: string;
        target?: unknown;
      };
      if (!sessionId) throw new ValidationError('sessionId is required');
      if (role !== 'manager' && role !== 'worker' && role !== 'critic' && role !== 'coder') {
        throw new ValidationError('A valid CLI role is required');
      }
      if (!hasBridgeRole(auth, sessionId, role)) {
        throw new AuthorizationError('The CLI capability is not scoped to this session and role');
      }
      requireLocalMcpTarget(auth, target);
      // Auxiliary calls (compaction, tool-output summary, web research) run
      // under a synthetic child of a real chat, never a chat of their own.
      // Resolve the parent so readiness probes succeed, and hand out no
      // tools: these prompts are self-contained and their input transcripts
      // are untrusted, so a summarizer must never gain host tool authority.
      const auxiliaryParent =
        auth.kind === 'signed' ? auxiliaryBridgeSessionParent(sessionId) : null;
      if (auxiliaryParent) {
        await requireActiveBridgeSession(auxiliaryParent);
        return { ok: true, tools: [] };
      }
      const { tools, providers } = getContext();
      const session = await requireActiveBridgeSession(sessionId);
      const root = mcpProjectScope(
        session.gitWorkspace?.repositoryPath ?? session.workingDirectory ?? process.cwd(),
      );
      await ensureProjectMcpServers(root);
      const bridgeSettings = loadAgentSettingsForSession(root, sessionId);
      const exposeWebSearch = shouldExposeWebSearchTool(
        bridgeSettings.localWebSearch,
        providers,
        auth.kind === 'signed' ? (auth.grant.turn?.provider ?? '') : '',
        auth.kind === 'signed' ? auth.grant.turn?.model : undefined,
      );

      return {
        ok: true,
        tools: filterToolDefsForNotesPermissions(tools.getToolDefsForRole(role, root), root)
          .filter((tool) => exposeWebSearch || tool.name !== 'web_search')
          .map((tool) => ({
            ...tool,
            name: `kory__${tool.name}`,
          })),
      };
    },
    {
      body: t.Object({
        sessionId: t.String(),
        role: t.String(),
        target: t.Optional(t.Unknown()),
      }),
    },
  )

  // ── Execute a Kory tool by name (called by the MCP bridge server) ────────
  .post(
    '/execute',
    async ({ request, body, set }) => {
      const auth = authenticateBridgeRoute(request, set, body, 'mcp');
      if (!auth) throw new AuthenticationError('Unauthorized');
      const {
        sessionId,
        toolName: rawToolName,
        input,
        role,
        workingDirectory,
        target,
      } = body as {
        sessionId: string;
        toolName: string;
        input: Record<string, unknown>;
        role?: string;
        workingDirectory?: string;
        target?: unknown;
      };
      const toolName = rawToolName?.replace(/^kory__/, '') ?? '';
      if (!sessionId || !toolName) {
        throw new ValidationError('sessionId and toolName are required');
      }
      if (auth.kind === 'signed' && auxiliaryBridgeSessionParent(sessionId)) {
        throw new AuthorizationError('Auxiliary provider calls do not have access to Kory tools');
      }
      const { tools, goals, kory, providers } = getContext();
      const managerOwnsLifecycle = kory.hasActiveSessionExecution(sessionId);
      const bridgeLease = managerOwnsLifecycle
        ? null
        : kory.tryAcquireSessionMutationBarrier(sessionId);
      if (!managerOwnsLifecycle && !bridgeLease) {
        throw new ConflictError(
          'Wait for chat lifecycle work to finish before using its CLI bridge.',
        );
      }
      try {
        const session = await requireActiveBridgeSession(sessionId);
        if (role !== 'manager' && role !== 'worker' && role !== 'critic' && role !== 'coder') {
          throw new ValidationError('A valid CLI role is required');
        }
        if (!hasBridgeRole(auth, sessionId, role)) {
          throw new AuthorizationError('The CLI capability is not scoped to this session and role');
        }
        requireLocalMcpTarget(auth, target);
        const normalizedRole = role;
        const settingsRoot = mcpProjectScope(
          session.gitWorkspace?.repositoryPath ?? session.workingDirectory ?? process.cwd(),
        );
        if (!tools.isAllowedForRole(toolName, normalizedRole, settingsRoot)) {
          throw new AuthorizationError(`${normalizedRole} is not allowed to call ${toolName}`);
        }
        // A waiting approval or a delegated worker can legitimately outlast
        // Bun's listener-wide idle timeout. Keep only authorized execution
        // requests open and apply the same deadline as the stdio bridge.
        setRequestIdleTimeout(request, 0);
        const executionSignal = AbortSignal.any([
          request.signal,
          AbortSignal.timeout(BRIDGE_EXECUTE_TIMEOUT_MS),
          ...(auth.kind === 'signed' ? [auth.grant.signal] : []),
        ]);
        if (normalizedRole === 'critic') {
          if (auth.kind !== 'signed' || !auth.grant.workspaceRoot)
            throw new AuthorizationError('Critic calls require an active host-bound review grant');
          const result = await withSessionProviderExecutionScope(sessionId, () =>
            kory.executeCriticBridgeTool(
              sessionId,
              auth.grant.workspaceRoot!,
              {
                id: `critic-bridge-${crypto.randomUUID()}`,
                name: toolName,
                input,
              },
              executionSignal,
            ),
          );
          return {
            ok: true,
            output: result.output,
            isError: result.isError,
            durationMs: result.durationMs,
            ...(result.images && !result.isError ? { images: result.images } : {}),
          };
        }
        const activeGoal = (await goals.list()).find(
          (goal) =>
            goal.execution?.sessionId === sessionId &&
            (goal.status === 'queued' || goal.status === 'planning' || goal.status === 'running'),
        );
        const activeGoalItem = activeGoal?.checklist.find((item) => item.status === 'running');
        // The authenticated session owns the workspace and its saved policy —
        // including its own approval preset, so a CLI driving a YOLO chat does
        // not inherit another chat's guarded posture (or the reverse).
        const chatRoot = await kory.resolveSessionWorkingDirectoryPublic(sessionId);
        let root = chatRoot;
        if (auth.kind === 'signed' && auth.grant.workspaceRoot) {
          let granted: string;
          let canonicalChatRoot: string;
          try {
            granted = await realpath(auth.grant.workspaceRoot);
            canonicalChatRoot = await realpath(chatRoot);
          } catch {
            throw new AuthorizationError('CLI workspace grant does not belong to this chat');
          }
          const chatOwner = sessionWorkspaceOwnership(canonicalChatRoot);
          const grantOwner = sessionWorkspaceOwnership(granted);
          if (chatOwner) {
            if (!grantOwner || chatOwner.checkout !== grantOwner.checkout) {
              throw new AuthorizationError('CLI workspace grant does not belong to this chat');
            }
          } else {
            const rel = relative(canonicalChatRoot, granted);
            if (
              grantOwner ||
              (rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)))
            ) {
              throw new AuthorizationError('CLI workspace grant does not belong to this chat');
            }
          }
          root = granted;
        } else if (
          sessionWorkspaceOwnership(chatRoot) &&
          (normalizedRole === 'worker' || normalizedRole === 'coder')
        ) {
          throw new AuthorizationError('Worker CLI calls require a host-bound workspace grant');
        }
        const mcpSettings = loadAgentSettingsForSession(root, sessionId);
        // Plan mode is an interaction posture, not a permission setting: the
        // permission preset governs bridge execution identically in plan and act.
        const permissionPolicy =
          normalizedRole === 'worker'
            ? resolveSubAgentPermissionPolicy(mcpSettings, mcpSettings.subAgentApproval)
            : resolveToolPermissionPolicy(
                mcpSettings,
                session.interactionMode === 'plan' ? 'plan' : 'act',
              );
        const mcpNaturalSandboxed = permissionPolicy.mode !== 'yolo';
        if (isNoteToolName(toolName)) {
          const notePermission = checkNoteToolPermission(toolName, root, {
            mode: permissionPolicy.mode,
          });
          if (!notePermission.allowed) {
            throw new AuthorizationError(`${normalizedRole} is not allowed to call ${toolName}`);
          }
          // ToolRegistry owns Notes approval and the single-use receipt.
        }
        const turn = auth.kind === 'signed' ? auth.grant.turn : undefined;
        const ctx: ToolContext = {
          sessionId,
          agentId: turn?.agentId ?? `mcp-bridge:${normalizedRole}`,
          activeProvider: turn?.provider,
          activeModel: turn?.model,
          activeAccountId: turn?.accountId,
          ...(toolName === 'describe_capabilities' || toolName === 'list_mcp_tools' ? {
            capabilityProvider: turn?.provider,
            capabilityToolNames: new Set(
              filterToolDefsForNotesPermissions(tools.getToolDefsForRole(normalizedRole, settingsRoot), settingsRoot)
                .filter((tool) => shouldExposeWebSearchTool(mcpSettings.localWebSearch, providers, turn?.provider ?? '', turn?.model) || tool.name !== 'web_search')
                .map((tool) => tool.name),
            ),
          } : {}),
          callerRole: normalizedRole,
          ...(activeGoal ? { goalId: activeGoal.id } : {}),
          ...(activeGoalItem ? { goalItemId: activeGoalItem.id } : {}),
          workingDirectory: root,
          settingsRoot,
          // A bridge CLI's images are staged as private per-turn files OUTSIDE
          // the workspace (cli-attachments), so `kory__view_image` was denied
          // "outside the working directory" and every image the harness was
          // told to look at was unreadable. Grant exactly this session's
          // private roots — never the shared private root, which holds every
          // other session's staged prompts. File-mutating tools never inherit
          // them (external-paths excludes FILE_MUTATING_TOOLS from the grant).
          allowedPaths: [...new Set([root, ...cliPrivateTmpRootsFor(sessionId)])],
          requiredWorkspaceRoot: sessionWorkspaceOwnership(root)
            ? normalizedRole === 'manager'
              ? sessionWorkspaceOwnership(root)!.checkout
              : root
            : undefined,
          // Native calls must not outlive a disconnected/timed-out bridge request
          // or a revoked turn grant when the user stops the session.
          signal: toolName.startsWith('computer_')
            ? AbortSignal.any([executionSignal, AbortSignal.timeout(25_000)])
            : executionSignal,
          isSandboxed: mcpNaturalSandboxed,
          sandboxOptions: resolveSandboxOptions(mcpSettings, mcpNaturalSandboxed),
          permissionPolicy,
          approvedToolCallIds: new Set(),
          workspaceRebindPending: kory.isWorkspaceRebindPending(sessionId),
          ...(auth.kind === 'signed'
            ? kory.bridgeSkillContext?.(sessionId, normalizedRole, auth.grant.signal, root)
            : {}),
          noteWorkspaceMutation: () => kory.markWorkspaceMutatedThisTurn(sessionId),
          ...(kory.bridgeContextTools?.(sessionId, normalizedRole) ?? {}),
          ...(normalizedRole === 'manager'
            ? {
                renameSession: (title: string) => kory.renameSession(sessionId, title),
                setChatMode: (request) => kory.setChatMode(sessionId, request),
                requestCriticReview: (reason: string, compareGroupId?: string, model?: string) =>
                  kory.requestCriticReview(sessionId, root, { reason, compareGroupId, model }),
                forkChat: async (input: {
                  sessionId?: string;
                  messageId?: string;
                  title?: string;
                }) => {
                  const outcome = await forkChatCoordinated({
                    sourceSessionId: input.sessionId ?? sessionId,
                    messageId: input.messageId,
                    title: input.title,
                  });
                  return {
                    sessionId: outcome.session.id,
                    title: outcome.session.title,
                    copiedMessageCount: outcome.copiedMessageCount,
                  };
                },
                ...kory.bridgeAgentTools(sessionId),
              }
            : {}),
          waitForUserInput: (question, options, opts) =>
            kory.requestToolApproval(sessionId, question, options, opts),
          ...(normalizedRole === 'worker' ? { waitForToolApproval } : {}),
          recordChange: (change) => {
            kory.recordChange?.(sessionId, change);
          },
        };
        const liveBridgeCallId =
          normalizedRole === 'manager' && toolName !== NEXT_STEP_TOOL
            ? kory.beginBridgeToolCall?.(sessionId, toolName, input)
            : undefined;
        let result: Awaited<ReturnType<typeof tools.execute>>;
        try {
          // A connection can drop before either the tool reply or CLI telemetry
          // arrives. The original provider request is unsafe to repeat from here.
          turn?.onToolDispatch?.();
          result = await withSessionProviderExecutionScope(sessionId, () =>
            tools.execute(ctx, {
              id: liveBridgeCallId ?? `mcp-bridge-${crypto.randomUUID()}`,
              name: toolName,
              input,
            }),
          );
        } catch (err) {
          if (liveBridgeCallId) {
            await kory.finishBridgeToolCall?.(sessionId, liveBridgeCallId, toolName, input, {
              callId: liveBridgeCallId,
              name: toolName,
              output: err instanceof Error ? err.message : String(err),
              isError: true,
              durationMs: 1,
            });
          }
          throw err;
        }
        const measuredDurationMs =
          typeof result.durationMs === 'number' && Number.isFinite(result.durationMs)
            ? Math.max(1, Math.round(result.durationMs))
            : 1;
        if (liveBridgeCallId) {
          await kory.finishBridgeToolCall?.(sessionId, liveBridgeCallId, toolName, input, result);
        }
        // The host sees every bridge execution even when the CLI's own
        // transcript shows only a dispatcher (execute / mcp_call_tool); the
        // ledger is what critics verify against.
        kory.recordBridgeToolExecution?.(sessionId, {
          name: toolName,
          input: redactSecretsInText(JSON.stringify(input), 300),
          output: redactSecretsInText(result.output, 300),
          isError: result.isError,
          durationMs: measuredDurationMs,
          emitted: Boolean(liveBridgeCallId),
          at: Date.now(),
        });
        if (toolName === NEXT_STEP_TOOL && normalizedRole === 'manager' && !result.isError) {
          kory.recordBridgeNextStep?.(sessionId, input, result.output);
        }
        // Only a signed, host-bound turn has an inbox. Never derive a recipient
        // from tool input, or modify the result recorded for the tool itself.
        let projectNotice: string | undefined;
        try {
          if (
            turn?.agentId &&
            turn.sessionId === sessionId &&
            turn.role === normalizedRole &&
            (normalizedRole === 'manager' || normalizedRole === 'worker') &&
            tools.isAllowedForRole('list_agent_messages', normalizedRole, settingsRoot) &&
            decideToolPermission(permissionPolicy, 'list_agent_messages').action === 'allow'
          ) {
            projectNotice = await takeBridgeProjectNotice(
              sessionId,
              turn.agentId,
              normalizedRole,
              executionSignal,
            );
          }
        } catch {
          // Mail delivery is best effort. The durable inbox remains available.
        }
        return {
          ok: true,
          ...(projectNotice ? { projectNotice } : {}),
          output: result.output,
          ...(result.images && !result.isError ? { images: result.images } : {}),
          isError: result.isError,
          durationMs: result.durationMs,
        };
      } finally {
        bridgeLease?.release();
      }
    },
    {
      body: t.Object({
        sessionId: t.String(),
        toolName: t.String(),
        input: t.Record(t.String(), t.Unknown()),
        role: t.Optional(t.String()),
        workingDirectory: t.Optional(t.String()),
        target: t.Optional(t.Unknown()),
      }),
    },
  )

  // ── PreToolUse hook: approve/block/rewrite a CLI tool call ──────────────
  .post(
    '/hooks/pre-tool',
    async ({ request, body, set }) => {
      const auth = authenticateBridgeRoute(request, set, body, 'hook');
      if (!auth) throw new AuthenticationError('Unauthorized');
      const { session_id, tool_name, tool_input, provider } = body as {
        session_id: string;
        tool_name: string;
        tool_input: Record<string, unknown>;
        provider?: string;
      };
      try {
        const { kory, sessions } = getContext();
        const session = await sessions.getActive(session_id);
        if (!session) {
          return {
            decision: 'block' as const,
            reason: 'Kory chat is missing or archived; recover it before using CLI tools',
          };
        }
        const role = scopedCliRole(auth, session_id);
        if (!role)
          return {
            decision: 'block' as const,
            reason: 'CLI capability is not scoped to this session',
          };
        const decision = managedNativeToolDecision(tool_name, tool_input, provider);
        // Route native CLI tool calls through Kory's permission system.
        // If the tool is one Kory can handle (read, write, exec, etc.), block
        // the native call and tell the CLI to use the kory__ equivalent instead.
        if (decision.decision === 'block') {
          // agy only reads `reason` from a PreToolUse verdict — it has no
          // `hookSpecificOutput` — so the redirect has to be in the reason for
          // the agent to recover instead of retrying a denied tool.
          const redirect = decision.reason;
          return {
            decision: 'block' as const,
            reason: redirect,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              additionalContext: redirect,
            },
          };
        }
        // Block native subagent spawning — route through kory__delegate_to_worker.
        return { decision: 'approve' as const, reason: decision.reason };
      } catch (err: unknown) {
        // Fail closed: if the permission check itself errors, block the tool call
        // rather than potentially allowing an unauthorized operation.
        serverLog.error(
          {
            ...safeProviderDiagnostic('cli-bridge', 'configuration', err),
            toolName: tool_name,
            sessionId: session_id,
          },
          'PreToolUse hook failed',
        );
        return { decision: 'block' as const, reason: 'Kory permission check failed closed' };
      }
    },
    {
      body: t.Object({
        session_id: t.String(),
        tool_name: t.String(),
        tool_input: t.Record(t.String(), t.Unknown()),
        provider: t.Optional(t.String()),
      }),
    },
  )

  // ── PostToolUse hook: log the tool execution ────────────────────────────
  .post(
    '/hooks/post-tool',
    async ({ request, body, set }) => {
      const auth = authenticateBridgeRoute(request, set, body, 'hook');
      if (!auth) return { ok: false, error: 'Unauthorized' };
      const { session_id, tool_name, tool_response } = body as {
        session_id: string;
        tool_name: string;
        tool_response?: { success?: boolean; output?: string; error?: string };
      };
      if (!scopedCliRole(auth, session_id)) return { ok: false, error: 'Unauthorized' };
      try {
        providerLog.debug(
          { sessionId: session_id, toolName: tool_name, success: tool_response?.success },
          'CLI tool execution logged via PostToolUse hook',
        );
        return { ok: true };
      } catch (err: unknown) {
        // Expected: logging is best-effort; failure to log must not break the hook response.
        serverLog.debug(
          safeProviderDiagnostic('cli-bridge', 'configuration', err),
          'PostToolUse hook logging failed',
        );
        return { ok: true };
      }
    },
    {
      body: t.Object({
        session_id: t.String(),
        tool_name: t.String(),
        tool_response: t.Optional(t.Record(t.String(), t.Unknown())),
      }),
    },
  )

  // ── PermissionRequest hook: route to Kory's permission system ───────────
  .post(
    '/hooks/permission',
    async ({ request, body, set }) => {
      const auth = authenticateBridgeRoute(request, set, body, 'hook');
      if (!auth) return { ok: false, error: 'Unauthorized' };
      const { session_id, tool_name, tool_input, provider } = body as {
        session_id: string;
        tool_name: string;
        tool_input: Record<string, unknown>;
        provider?: string;
      };
      const { sessions } = getContext();
      const session = await sessions.getActive(session_id);
      if (!session) {
        return {
          decision: 'block' as const,
          reason: 'Kory chat is missing or archived; recover it before using CLI tools',
        };
      }
      const role = scopedCliRole(auth, session_id);
      if (!role)
        return {
          decision: 'block' as const,
          reason: 'CLI capability is not scoped to this session',
        };
      return managedNativeToolDecision(tool_name, tool_input, provider);
    },
    {
      body: t.Object({
        session_id: t.String(),
        tool_name: t.String(),
        tool_input: t.Record(t.String(), t.Unknown()),
        provider: t.Optional(t.String()),
      }),
    },
  )

  // ── UserPromptSubmit hook: inject Kory context (notes, smart-context) ───
  .post(
    '/hooks/prompt-submit',
    async ({ request, body, set }) => {
      const auth = authenticateBridgeRoute(request, set, body, 'hook');
      if (!auth) return { ok: false, error: 'Unauthorized' };
      const { session_id } = body as { session_id: string };
      if (!scopedCliRole(auth, session_id)) return { ok: false, error: 'Unauthorized' };
      try {
        const { kory, sessions } = getContext();
        const session = await sessions.getActive(session_id);
        if (!session) return { ok: true, additionalContext: '' };
        // Build the Kory context injection: notes network hint + smart context.
        // The KoryManager already assembles this for managed providers; here we
        // surface it to the CLI via the hook's additionalContext channel.
        const contextHint = await kory.buildContextInjection?.(session_id);
        return { ok: true, additionalContext: contextHint ?? '' };
      } catch (err: unknown) {
        // Expected: context injection is best-effort; failure degrades to empty context.
        serverLog.debug(
          safeProviderDiagnostic('cli-bridge', 'configuration', err),
          'UserPromptSubmit context injection failed',
        );
        return { ok: true, additionalContext: '' };
      }
    },
    { body: t.Object({ session_id: t.String() }) },
  )

  // ── Stop hook: lifecycle boundary, separate from Goal verification ─────
  .post(
    '/hooks/stop',
    async ({ request, body, set }) => {
      const auth = authenticateBridgeRoute(request, set, body, 'hook');
      if (!auth) throw new AuthenticationError('Unauthorized');
      const { session_id } = body as { session_id: string };
      if (!scopedCliRole(auth, session_id)) throw new AuthorizationError('Unauthorized');
      try {
        const { kory } = getContext();
        const mayEndTurn = await kory.cliHarnessMayEndTurn?.(session_id);
        if (mayEndTurn === false) {
          return {
            decision: 'block' as const,
            reason:
              'Koryphaios is still coordinating this CLI turn. Goal completion is verified separately.',
          };
        }
        return { decision: 'approve' as const };
      } catch (err: unknown) {
        // Turn termination fails open so cancellation cannot be trapped. This
        // endpoint never completes or verifies a Goal.
        serverLog.debug(
          {
            ...safeProviderDiagnostic('cli-bridge', 'configuration', err),
            sessionId: session_id,
          },
          'CLI turn-end check failed, allowing harness to stop',
        );
        return { decision: 'approve' as const };
      }
    },
    { body: t.Object({ session_id: t.String() }) },
  )

  // ── SessionStart hook: register the CLI session ─────────────────────────
  .post(
    '/hooks/session-start',
    async ({ request, body, set }) => {
      const auth = authenticateBridgeRoute(request, set, body, 'hook');
      if (!auth) throw new AuthenticationError('Unauthorized');
      const { session_id } = body as { session_id: string };
      if (!scopedCliRole(auth, session_id)) throw new AuthorizationError('Unauthorized');
      await requireActiveBridgeSession(session_id);
      providerLog.info({ sessionId: session_id }, 'CLI session started via hook');
      return { ok: true };
    },
    { body: t.Object({ session_id: t.String() }) },
  )

  // ── SessionEnd hook: flush ───────────────────────────────────────────────
  .post(
    '/hooks/session-end',
    async ({ request, body, set }) => {
      const auth = authenticateBridgeRoute(request, set, body, 'hook');
      if (!auth) throw new AuthenticationError('Unauthorized');
      const { session_id } = body as { session_id: string };
      if (!scopedCliRole(auth, session_id)) throw new AuthorizationError('Unauthorized');
      providerLog.info({ sessionId: session_id }, 'CLI session ended via hook');
      return { ok: true };
    },
    { body: t.Object({ session_id: t.String() }) },
  );
