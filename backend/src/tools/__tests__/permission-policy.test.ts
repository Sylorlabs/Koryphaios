import { describe, expect, it } from 'bun:test';
import { DEFAULT_AGENT_SETTINGS } from '../../agent-settings';
import {
  decideToolPermission,
  resolveToolPermissionPolicy,
  resolveSandboxOptions,
  resolveSubAgentPermissionPolicy,
  resolveSubAgentSandboxOptions,
} from '../permission-policy';
import { ToolRegistry, type Tool, type ToolContext } from '../registry';
import { osSandboxOperational } from '../../security/os-sandbox';

// isSandboxed=true in auto mode only holds where an engine can actually
// confine; on hosts where bubblewrap cannot create user namespaces the
// honest result is degraded (isSandboxed=false, degraded=true).
const sandboxOperational = osSandboxOperational();

function policy(
  mode: typeof DEFAULT_AGENT_SETTINGS.permissionMode,
  overrides: Partial<typeof DEFAULT_AGENT_SETTINGS> = {},
) {
  return resolveToolPermissionPolicy({
    ...DEFAULT_AGENT_SETTINGS,
    ...overrides,
    permissionMode: mode,
  });
}

describe('permission preset policy', () => {
  it('treats Plan as an interaction posture that never changes permission decisions', () => {
    // Plan is a mode, not a permission setting: the identical preset must
    // produce the identical decision in plan and act.
    for (const mode of ['guarded', 'edits', 'ask', 'custom', 'yolo'] as const) {
      for (const tool of ['read_file', 'write_file', 'bash', 'record_work_note', 'delete_file']) {
        const settings = { ...DEFAULT_AGENT_SETTINGS, permissionMode: mode };
        expect(decideToolPermission(resolveToolPermissionPolicy(settings, 'plan'), tool)).toEqual(
          decideToolPermission(resolveToolPermissionPolicy(settings, 'act'), tool),
        );
      }
    }
    const planYolo = resolveToolPermissionPolicy(
      { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'yolo' },
      'plan',
    );
    expect(planYolo.interactionMode).toBe('plan');
    expect(decideToolPermission(planYolo, 'write_file').action).toBe('allow');
    expect(decideToolPermission(planYolo, 'bash').action).toBe('allow');
  });

  it('keeps host read-only enforcement for internal anchored contexts only', () => {
    const readOnlyYolo = resolveToolPermissionPolicy(
      { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'yolo' },
      'act',
      true,
    );
    expect(readOnlyYolo.hostReadOnly).toBe(true);
    expect(decideToolPermission(readOnlyYolo, 'read_file').action).toBe('allow');
    expect(decideToolPermission(readOnlyYolo, 'write_file').action).toBe('deny');
    expect(decideToolPermission(readOnlyYolo, 'record_work_note').action).toBe('deny');
    expect(decideToolPermission(readOnlyYolo, 'bash').action).toBe('deny');
    // Read-only contexts govern workspace mutation, not orchestration. A
    // manager may delegate investigation; each worker still runs under its own
    // permission policy and worktree grant.
    expect(decideToolPermission(readOnlyYolo, 'delegate_to_worker').action).toBe('allow');
    expect(decideToolPermission(readOnlyYolo, 'manage_agents').action).toBe('allow');
    expect(decideToolPermission(readOnlyYolo, 'send_agent_message').action).toBe('allow');
    // User-facing Plan mode never sets the flag.
    const plan = resolveToolPermissionPolicy(DEFAULT_AGENT_SETTINGS, 'plan');
    expect(plan.hostReadOnly).toBe(false);
  });

  it('makes YOLO auto-allow defaults while preserving explicit Ask entries', () => {
    const yolo = policy('yolo', {
      autonomyLimitsEnabled: true,
      approvalThresholdLines: 1,
      toolPermissionsByTier: {
        yolo: { allow: [], block: [], ask: ['delete_file', 'read_terminal'] },
      },
    });
    expect(decideToolPermission(yolo, 'delete_file').action).toBe('ask');
    expect(decideToolPermission(yolo, 'bash').action).toBe('allow');
    expect(decideToolPermission(yolo, 'read_terminal').action).toBe('ask');
    expect(decideToolPermission(yolo, 'record_work_note').action).toBe('allow');
    expect(
      decideToolPermission(yolo, 'write_file', { fileCount: 10, linesChanged: 1000 }).action,
    ).toBe('allow');
    expect(decideToolPermission(policy('yolo', { toolBlocklist: ['bash'] }), 'bash').action).toBe(
      'deny',
    );
  });

  it('makes Guarded allow every file edit and ask only for risky non-edit actions', () => {
    const guarded = policy('guarded', {
      autonomyLimitsEnabled: true,
      approvalThresholdFiles: 2,
      approvalThresholdLines: 20,
    });
    expect(decideToolPermission(guarded, 'read_file').action).toBe('allow');
    expect(
      decideToolPermission(guarded, 'write_file', { fileCount: 1, linesChanged: 10 }).action,
    ).toBe('allow');
    expect(
      decideToolPermission(guarded, 'write_file', { fileCount: 10, linesChanged: 3000 }).action,
    ).toBe('allow');
    expect(decideToolPermission(guarded, 'delete_file').action).toBe('ask');
    expect(decideToolPermission(guarded, 'invoke_mcp_tool').action).toBe('ask');
    expect(decideToolPermission(guarded, 'control_linked_device').action).toBe('ask');
    // A session move is the owner's explicit exception: Guarded runs it.
    expect(decideToolPermission(guarded, 'transfer_session').action).toBe('allow');
    expect(decideToolPermission(guarded, 'schedule_monitor').action).toBe('ask');
    expect(decideToolPermission(guarded, 'start_workflow').action).toBe('ask');
    expect(decideToolPermission(guarded, 'record_work_note').action).toBe('allow');
    expect(decideToolPermission(guarded, 'bash').action).toBe('allow');
  });

  it('makes Accept Edits allow reads and edits while asking for other actions', () => {
    const edits = policy('edits');
    expect(decideToolPermission(edits, 'read_file').action).toBe('allow');
    expect(decideToolPermission(edits, 'edit_file').action).toBe('allow');
    expect(decideToolPermission(edits, 'bash').action).toBe('ask');
    expect(decideToolPermission(edits, 'delegate_to_worker').action).toBe('ask');
    expect(decideToolPermission(edits, 'record_work_note').action).toBe('ask');
  });

  it('moves a session without asking only in Guarded and YOLO, and follows the explicit setting', () => {
    expect(decideToolPermission(policy('yolo'), 'transfer_session').action).toBe('allow');
    expect(decideToolPermission(policy('guarded'), 'transfer_session').action).toBe('allow');
    expect(decideToolPermission(policy('edits'), 'transfer_session').action).toBe('ask');
    expect(decideToolPermission(policy('ask'), 'transfer_session').action).toBe('ask');
    expect(decideToolPermission(policy('custom'), 'transfer_session').action).toBe('ask');
    expect(
      decideToolPermission(policy('ask', { sessionTransferApproval: 'allow' }), 'transfer_session')
        .action,
    ).toBe('allow');
    expect(
      decideToolPermission(
        policy('guarded', { sessionTransferApproval: 'ask' }),
        'transfer_session',
      ).action,
    ).toBe('ask');
    // Explicit Ask overrides the default YOLO transfer decision.
    expect(
      decideToolPermission(policy('yolo', { sessionTransferApproval: 'ask' }), 'transfer_session')
        .action,
    ).toBe('ask');
  });

  it('makes Ask auto-allow reads and require approval only for writes', () => {
    const ask = policy('ask');
    expect(decideToolPermission(ask, 'read_file').action).toBe('allow');
    expect(decideToolPermission(ask, 'grep').action).toBe('allow');
    expect(decideToolPermission(ask, 'web_search').action).toBe('allow');
    expect(decideToolPermission(ask, 'list_notes').action).toBe('allow');
    expect(decideToolPermission(ask, 'read_note').action).toBe('allow');
    expect(decideToolPermission(ask, 'write_file').action).toBe('ask');
    expect(decideToolPermission(ask, 'edit_file').action).toBe('ask');
    expect(decideToolPermission(ask, 'bash').action).toBe('ask');
    expect(decideToolPermission(ask, 'record_work_note').action).toBe('ask');
    expect(decideToolPermission(ask, 'ask_user').action).toBe('allow');
  });

  it('makes every Custom switch affect the host decision', () => {
    const strict = policy('custom', {
      autoRunTools: false,
      autoApplySafeFixes: false,
      confirmRuleViolations: true,
    });
    expect(decideToolPermission(strict, 'read_file').action).toBe('ask');
    expect(decideToolPermission(strict, 'edit_file').action).toBe('ask');
    expect(decideToolPermission(strict, 'delete_file').action).toBe('ask');

    const permissive = policy('custom', {
      autoRunTools: true,
      autoApplySafeFixes: true,
      confirmRuleViolations: false,
    });
    expect(decideToolPermission(permissive, 'read_file').action).toBe('allow');
    expect(decideToolPermission(permissive, 'edit_file').action).toBe('allow');
    expect(decideToolPermission(permissive, 'delete_file').action).toBe('allow');
  });

  it('allows the session directory tools in Ask and Plan modes', () => {
    const ask = policy('ask');
    expect(decideToolPermission(ask, 'list_sessions').action).toBe('allow');
    expect(decideToolPermission(ask, 'read_session').action).toBe('allow');

    const plan = resolveToolPermissionPolicy(DEFAULT_AGENT_SETTINGS, 'plan');
    expect(decideToolPermission(plan, 'list_sessions').action).toBe('allow');
    expect(decideToolPermission(plan, 'read_session').action).toBe('allow');
  });

  it('auto-approves merge_chat_back in YOLO and asks in every other preset', () => {
    expect(decideToolPermission(policy('yolo'), 'merge_chat_back').action).toBe('allow');
    for (const mode of ['guarded', 'edits', 'ask', 'custom', 'sub-agent-user'] as const) {
      const decision = decideToolPermission(policy(mode), 'merge_chat_back');
      expect(decision.action, mode).toBe('ask');
    }
    expect(decideToolPermission(policy('guarded'), 'merge_chat_back').reason).toContain(
      'needs your approval',
    );
  });

  it('leaves merge_chat_back to the preset in Plan mode and honors blocklist precedence', () => {
    const planYolo = resolveToolPermissionPolicy(
      { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'yolo' },
      'plan',
    );
    expect(decideToolPermission(planYolo, 'merge_chat_back').action).toBe('allow');
    const planGuarded = resolveToolPermissionPolicy(
      { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'guarded' },
      'plan',
    );
    expect(decideToolPermission(planGuarded, 'merge_chat_back').action).toBe('ask');
    const blocked = policy('yolo', { toolBlocklist: ['merge_chat_back'] });
    expect(decideToolPermission(blocked, 'merge_chat_back').action).toBe('deny');
  });

  it('applies normal mutating-tool policy to isolate_chat', () => {
    expect(decideToolPermission(policy('yolo'), 'isolate_chat').action).toBe('allow');
    expect(decideToolPermission(policy('ask'), 'isolate_chat').action).toBe('ask');
    // Plan is an interaction posture, not a permission setting: the decision is
    // identical to act for the same preset.
    const plan = resolveToolPermissionPolicy(DEFAULT_AGENT_SETTINGS, 'plan');
    const act = resolveToolPermissionPolicy(DEFAULT_AGENT_SETTINGS, 'act');
    expect(decideToolPermission(plan, 'isolate_chat')).toEqual(
      decideToolPermission(act, 'isolate_chat'),
    );
  });
});

describe('ToolRegistry host enforcement', () => {
  const tool: Tool = {
    name: 'delete_file',
    description: 'test deletion gate',
    inputSchema: {},
    run: async (_ctx, call) => ({
      callId: call.id,
      name: call.name,
      output: 'ran',
      isError: false,
      durationMs: 0,
    }),
  };

  function context(mode: typeof DEFAULT_AGENT_SETTINGS.permissionMode): ToolContext {
    return {
      sessionId: 'permission-test',
      workingDirectory: process.cwd(),
      permissionPolicy: policy(mode),
    };
  }

  it('fails closed when approval is required but no human channel exists', async () => {
    const registry = new ToolRegistry();
    registry.register(tool);
    const result = await registry.execute(context('guarded'), {
      id: 'delete-1',
      name: 'delete_file',
      input: { path: 'example.txt' },
    });
    expect(result.isError).toBe(true);
    expect(result.output).toContain('no human approval channel');
  });

  it('runs only after an explicit one-time approval', async () => {
    const registry = new ToolRegistry();
    registry.register(tool);
    const ctx = context('guarded');
    ctx.waitForUserInput = async () => 'Allow once';
    const result = await registry.execute(ctx, {
      id: 'delete-2',
      name: 'delete_file',
      input: { path: 'example.txt' },
    });
    expect(result).toMatchObject({ isError: false, output: 'ran' });
    // Approval receipts are invocation-bound and removed in ToolRegistry's finally block.
    expect(ctx.approvedToolCallIds?.has('delete-2')).toBe(false);
  });

  it('runs without asking in true YOLO mode', async () => {
    const registry = new ToolRegistry();
    registry.register(tool);
    const ctx = context('yolo');
    ctx.waitForUserInput = async () => {
      throw new Error('YOLO must not ask');
    };
    const result = await registry.execute(ctx, {
      id: 'delete-3',
      name: 'delete_file',
      input: { path: 'example.txt' },
    });
    expect(result).toMatchObject({ isError: false, output: 'ran' });
  });
});

describe('resolveSandboxOptions', () => {
  it('auto mode confines under guarded, including the direct manager path', () => {
    // The permission preset now sets the strict end of the range: guarded is the
    // user saying they want the tight posture, so every agent shell is confined.
    expect(resolveSandboxOptions(DEFAULT_AGENT_SETTINGS, true).isSandboxed).toBe(
      sandboxOperational,
    );
    expect(resolveSandboxOptions(DEFAULT_AGENT_SETTINGS, false).isSandboxed).toBe(
      sandboxOperational,
    );
    const standard = { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'edits' as const };
    expect(resolveSandboxOptions(standard, true).isSandboxed).toBe(sandboxOperational);
    expect(resolveSandboxOptions(standard, false).isSandboxed).toBe(false);
  });

  it('guarded closes network and path reach without removing a policy grant', () => {
    const guarded = {
      ...DEFAULT_AGENT_SETTINGS,
      permissionMode: 'guarded' as const,
      sandbox: { ...DEFAULT_AGENT_SETTINGS.sandbox, network: true, pathConfinement: false },
    };
    const resolved = resolveSandboxOptions(guarded, true);
    expect(resolved.network).toBe(false);
    expect(resolved.pathConfinement).toBe(true);
    // Strictness narrows reach; it never refuses a capability the policy grants,
    // so window capture stays available to a guarded session.
    expect(resolved.isSandboxed).toBe(sandboxOperational);
  });

  it('always mode sandboxes even the direct manager path', () => {
    const settings = {
      ...DEFAULT_AGENT_SETTINGS,
      sandbox: { ...DEFAULT_AGENT_SETTINGS.sandbox, mode: 'always' as const },
    };
    expect(resolveSandboxOptions(settings, false).isSandboxed).toBe(sandboxOperational);
  });

  it('off mode disables the sandbox regardless of natural state', () => {
    const settings = {
      ...DEFAULT_AGENT_SETTINGS,
      sandbox: { ...DEFAULT_AGENT_SETTINGS.sandbox, mode: 'off' as const },
    };
    expect(resolveSandboxOptions(settings, true).isSandboxed).toBe(false);
  });

  it('carries granular toggles from settings', () => {
    const settings = {
      ...DEFAULT_AGENT_SETTINGS,
      sandbox: { ...DEFAULT_AGENT_SETTINGS.sandbox, metacharacters: false, network: false },
    };
    const resolved = resolveSandboxOptions(settings, true);
    expect(resolved.metacharacters).toBe(false);
    expect(resolved.network).toBe(false);
    expect(resolved.commandWhitelist).toBe(true);
  });

  it('falls back to defaults when settings.sandbox is missing', () => {
    const resolved = resolveSandboxOptions(undefined, true);
    expect(resolved.isSandboxed).toBe(sandboxOperational);
    expect(resolved.commandWhitelist).toBe(true);
    expect(resolved.metacharacters).toBe(true);
  });

  it('YOLO permission mode leaves the shell unconstrained', () => {
    // Yolo is the user saying the run is unconstrained, so the permission level
    // decides confinement just as it decides prompts.
    const yolo = { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'yolo' as const };
    expect(resolveSandboxOptions(yolo, true).isSandboxed).toBe(false);
    expect(resolveSandboxOptions(yolo, false).isSandboxed).toBe(false);

    // An explicit request for confinement still overrides the preset.
    const yoloAlways = {
      ...yolo,
      sandbox: { ...DEFAULT_AGENT_SETTINGS.sandbox, mode: 'always' as const },
    };
    expect(resolveSandboxOptions(yoloAlways, false).isSandboxed).toBe(sandboxOperational);
    expect(resolveSandboxOptions(yolo, true, 'always').isSandboxed).toBe(true);
  });

  it('workspace.sandbox=off disables confinement even for a naturally sandboxed agent', () => {
    expect(resolveSandboxOptions(DEFAULT_AGENT_SETTINGS, true, 'off').isSandboxed).toBe(false);
  });

  it("workspace.sandbox='always' confines even the direct manager path", () => {
    expect(resolveSandboxOptions(DEFAULT_AGENT_SETTINGS, false, 'always').isSandboxed).toBe(true);
  });
});

describe('sub-agent approval policy', () => {
  it('manager mode inherits the manager permission preset', () => {
    const guarded = { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'guarded' as const };
    expect(resolveSubAgentPermissionPolicy(guarded, 'manager').mode).toBe('guarded');

    const ask = { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'ask' as const };
    expect(resolveSubAgentPermissionPolicy(ask, 'manager').mode).toBe('ask');
  });

  it('user mode uses sub-agent-user so reads are free but mutations prompt', () => {
    const yolo = { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'yolo' as const };
    const policy = resolveSubAgentPermissionPolicy(yolo, 'user');
    expect(policy.mode).toBe('sub-agent-user');
    // Reads are free
    expect(decideToolPermission(policy, 'read_file').action).toBe('allow');
    expect(decideToolPermission(policy, 'grep').action).toBe('allow');
    expect(decideToolPermission(policy, 'glob').action).toBe('allow');
    // Mutations prompt
    expect(decideToolPermission(policy, 'write_file').action).toBe('ask');
    expect(decideToolPermission(policy, 'delete_file').action).toBe('ask');
    expect(decideToolPermission(policy, 'bash').action).toBe('ask');
  });

  it('auto mode forces YOLO so workers run without approval prompts', () => {
    const ask = { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'ask' as const };
    expect(resolveSubAgentPermissionPolicy(ask, 'auto').mode).toBe('yolo');
  });

  it('does not erase explicit chat restrictions when the worker approval role differs', () => {
    const base = {
      ...DEFAULT_AGENT_SETTINGS,
      permissionMode: 'guarded' as const,
      toolPermissionsByTier: {
        guarded: { allow: [], block: ['write_file', 'manage_context'], ask: ['read_file'] },
        yolo: { allow: ['write_file', 'read_file'], block: ['grep'], ask: [] },
      },
    };
    for (const role of ['auto', 'user', 'manager'] as const) {
      const worker = resolveSubAgentPermissionPolicy(base, role);
      expect(decideToolPermission(worker, 'write_file').action).toBe('deny');
      expect(decideToolPermission(worker, 'manage_context').action).toBe('deny');
      expect(decideToolPermission(worker, 'read_file').action).toBe('ask');
    }
    expect(decideToolPermission(resolveSubAgentPermissionPolicy(base, 'auto'), 'grep').action).toBe(
      'deny',
    );
    const yolo = {
      ...base,
      permissionMode: 'yolo' as const,
      toolPermissionsByTier: {
        ...base.toolPermissionsByTier,
        yolo: { allow: [], block: ['write_file'], ask: ['read_file'] },
      },
    };
    for (const role of ['auto', 'user', 'manager'] as const) {
      const worker = resolveSubAgentPermissionPolicy(yolo, role);
      expect(decideToolPermission(worker, 'read_file').action).toBe('ask');
      expect(decideToolPermission(worker, 'write_file').action).toBe('deny');
    }
  });

  it('undefined falls back to manager inheritance', () => {
    const guarded = { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'guarded' as const };
    expect(resolveSubAgentPermissionPolicy(guarded, undefined).mode).toBe('guarded');
  });

  it('auto mode keeps workers confined regardless of approval mode', () => {
    // The sub-agent approval mode governs prompts only. A worker always keeps
    // its worktree jail, including under 'auto' (YOLO-equivalent) approval.
    const settings = {
      ...DEFAULT_AGENT_SETTINGS,
      sandbox: { ...DEFAULT_AGENT_SETTINGS.sandbox, mode: 'always' as const },
    };
    expect(resolveSubAgentSandboxOptions(settings, 'auto', true).isSandboxed).toBe(
      sandboxOperational,
    );
    expect(resolveSubAgentSandboxOptions(settings, 'manager', true).isSandboxed).toBe(
      sandboxOperational,
    );
    expect(resolveSubAgentSandboxOptions(settings, 'user', true).isSandboxed).toBe(
      sandboxOperational,
    );
  });

  it('a YOLO chat posture leaves workers unsandboxed like the manager', () => {
    // The chat's durable YOLO preset disables OS confinement for workers too:
    // their ToolContext carries the same sandbox posture as the manager and no
    // mandatory workspace root. Non-YOLO postures keep the confinement.
    const yolo = {
      ...DEFAULT_AGENT_SETTINGS,
      permissionMode: 'yolo' as const,
      sandbox: { ...DEFAULT_AGENT_SETTINGS.sandbox, mode: 'off' as const },
    };
    expect(resolveSubAgentSandboxOptions(yolo, 'manager', true).isSandboxed).toBe(false);
    const confined = {
      ...DEFAULT_AGENT_SETTINGS,
      sandbox: { ...DEFAULT_AGENT_SETTINGS.sandbox, mode: 'always' as const },
    };
    expect(resolveSubAgentSandboxOptions(confined, 'manager', true).isSandboxed).toBe(
      sandboxOperational,
    );
  });

  it("workspace.sandbox='off' leaves workers unconfined", () => {
    expect(
      resolveSubAgentSandboxOptions(DEFAULT_AGENT_SETTINGS, 'auto', true, 'off').isSandboxed,
    ).toBe(false);
  });

  it('user mode honors the sandbox settings', () => {
    const settings = {
      ...DEFAULT_AGENT_SETTINGS,
      sandbox: { ...DEFAULT_AGENT_SETTINGS.sandbox, mode: 'always' as const },
    };
    expect(resolveSubAgentSandboxOptions(settings, 'user', true).isSandboxed).toBe(
      sandboxOperational,
    );
  });

  it('manager mode honors the sandbox settings', () => {
    const settings = { ...DEFAULT_AGENT_SETTINGS };
    expect(resolveSubAgentSandboxOptions(settings, 'manager', true).isSandboxed).toBe(
      sandboxOperational,
    );
    expect(resolveSubAgentSandboxOptions(settings, 'manager', false).isSandboxed).toBe(
      sandboxOperational,
    );

    // The chat's durable YOLO preset applies to delegated work too: a worker
    // in a yolo chat runs unsandboxed like the manager, with no worktree jail.
    const yolo = { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'yolo' as const };
    expect(resolveSubAgentSandboxOptions(yolo, 'auto', true).isSandboxed).toBe(false);
    expect(resolveSubAgentSandboxOptions(yolo, 'auto', false).isSandboxed).toBe(false);
  });
});

describe('sub-agent approval integration with ToolRegistry', () => {
  const riskyTool: Tool = {
    name: 'delete_file',
    description: 'Delete a file (risky tool)',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    category: 'file-edit',
    run: async (_ctx, call) => ({
      callId: call.id,
      name: 'delete_file',
      output: 'ran',
      isError: false,
      durationMs: 0,
    }),
  };
  const editTool: Tool = {
    name: 'write_file',
    description: 'Write a file (file-edit tool, not risky)',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
    category: 'file-edit',
    run: async (_ctx, call) => ({
      callId: call.id,
      name: 'write_file',
      output: 'ran',
      isError: false,
      durationMs: 0,
    }),
  };
  const registry = new ToolRegistry();
  registry.register(riskyTool);
  registry.register(editTool);

  function workerCtx(
    approval: 'manager' | 'user' | 'auto',
    baseSettingsOverrides: Partial<typeof DEFAULT_AGENT_SETTINGS> = {},
  ): ToolContext {
    const baseSettings = { ...DEFAULT_AGENT_SETTINGS, ...baseSettingsOverrides };
    const ctx: ToolContext = {
      sessionId: 'sub-agent-integration',
      workingDirectory: '/tmp/test',
      permissionPolicy: resolveSubAgentPermissionPolicy(baseSettings, approval),
      sandboxOptions: resolveSubAgentSandboxOptions(baseSettings, approval, true),
      approvedToolCallIds: new Set(),
      waitForUserInput: async () => 'Reject', // simulate user rejecting
    };
    return ctx;
  }

  it('worker auto cannot execute a stub tool against explicit chat Ask or Block without approval', async () => {
    const settings = {
      permissionMode: 'yolo' as const,
      toolPermissionsByTier: { yolo: { allow: [], block: ['write_file'], ask: ['delete_file'] } },
    };
    let approvals = 0;
    const ctx = workerCtx('auto', settings);
    ctx.waitForUserInput = async () => {
      approvals++;
      return 'Reject';
    };
    const blocked = await registry.execute(ctx, {
      id: 'explicit-role-block',
      name: 'write_file',
      input: { path: 'safe-fixture.txt', content: 'not written' },
    });
    expect(blocked.isError).toBe(true);
    expect(approvals).toBe(0);
    const denied = await registry.execute(ctx, {
      id: 'explicit-role-ask',
      name: 'delete_file',
      input: { path: 'safe-fixture.txt' },
    });
    expect(denied.isError).toBe(true);
    expect(approvals).toBe(1);
    ctx.waitForUserInput = async () => {
      approvals++;
      return 'Allow once';
    };
    const approved = await registry.execute(ctx, {
      id: 'explicit-role-approved',
      name: 'delete_file',
      input: { path: 'safe-fixture.txt' },
    });
    expect(approved.output).toBe('ran');
    expect(approved.isError).toBe(false);
    expect(approvals).toBe(2);
  });

  it('user mode prompts the user via waitForUserInput for a risky tool', async () => {
    const ctx = workerCtx('user', { permissionMode: 'yolo' });
    // Even though the base preset is YOLO, user mode forces sub-agent-user.
    const result = await registry.execute(ctx, {
      id: 'sub-agent-user-1',
      name: 'delete_file',
      input: { path: 'example.txt' },
    });
    expect(result.isError).toBe(true);
    expect(result.output).toContain('rejected');
  });

  it('user mode also prompts for file edits (writes are mutations)', async () => {
    const ctx = workerCtx('user', { permissionMode: 'yolo' });
    const result = await registry.execute(ctx, {
      id: 'sub-agent-user-2',
      name: 'write_file',
      input: { path: 'example.txt', content: 'test' },
    });
    // File edits are mutations → user must approve → user rejected.
    expect(result.isError).toBe(true);
    expect(result.output).toContain('rejected');
  });

  it('user mode allows read-only tools without prompting', async () => {
    const ctx = workerCtx('user', { permissionMode: 'ask' });
    let prompted = false;
    ctx.waitForUserInput = async () => {
      prompted = true;
      return 'Allow once';
    };
    // read_file is read-only → sub-agent-user allows it without prompting.
    // We don't have a read_file tool registered, but we can verify the policy
    // decision directly.
    const decision = decideToolPermission(ctx.permissionPolicy, 'read_file');
    expect(decision.action).toBe('allow');
    expect(prompted).toBe(false);
  });

  it('auto mode bypasses all approval for a risky tool', async () => {
    const ctx = workerCtx('auto', { permissionMode: 'ask' });
    // Even though the base preset is Ask, auto mode forces YOLO.
    let prompted = false;
    ctx.waitForUserInput = async () => {
      prompted = true;
      return 'Allow once';
    };
    const result = await registry.execute(ctx, {
      id: 'sub-agent-auto-1',
      name: 'delete_file',
      input: { path: 'example.txt' },
    });
    expect(prompted).toBe(false);
    expect(result).toMatchObject({ isError: false, output: 'ran' });
  });

  it('manager mode inherits guarded: file edits allowed, risky tools prompt', async () => {
    const ctx = workerCtx('manager', { permissionMode: 'guarded' });
    // write_file is a FILE_EDIT_TOOL (not risky) → guarded allows without prompting.
    let prompted = false;
    ctx.waitForUserInput = async () => {
      prompted = true;
      return 'Deny';
    };
    const editResult = await registry.execute(ctx, {
      id: 'sub-agent-manager-1',
      name: 'write_file',
      input: { path: 'example.txt', content: 'test' },
    });
    expect(prompted).toBe(false);
    expect(editResult).toMatchObject({ isError: false, output: 'ran' });

    // delete_file is risky → guarded prompts. User denies → tool not run.
    const riskyResult = await registry.execute(ctx, {
      id: 'sub-agent-manager-2',
      name: 'delete_file',
      input: { path: 'example.txt' },
    });
    expect(prompted).toBe(true);
    expect(riskyResult.isError).toBe(true);
  });

  it('auto approval still confines bash commands', () => {
    const ctx = workerCtx('auto', {
      permissionMode: 'ask',
      sandbox: { ...DEFAULT_AGENT_SETTINGS.sandbox, mode: 'always' },
    });
    // Approval is bypassed; the kernel boundary is not.
    expect(ctx.permissionPolicy?.mode).toBe('yolo');
    expect(ctx.sandboxOptions?.isSandboxed).toBe(sandboxOperational);
  });

  it('user mode keeps the sandbox active', () => {
    const ctx = workerCtx('user', {
      sandbox: { ...DEFAULT_AGENT_SETTINGS.sandbox, mode: 'always' },
    });
    expect(ctx.sandboxOptions?.isSandboxed).toBe(sandboxOperational);
  });
});

describe('tool allowlist and blocklist', () => {
  function policyWith(overrides: Partial<typeof DEFAULT_AGENT_SETTINGS> = {}) {
    return resolveToolPermissionPolicy({ ...DEFAULT_AGENT_SETTINGS, ...overrides });
  }

  it('blocklist denies a tool regardless of permission mode', () => {
    const p = policyWith({ permissionMode: 'yolo', toolBlocklist: ['bash'] });
    expect(decideToolPermission(p, 'bash')).toMatchObject({ action: 'deny' });
  });

  it('blocklist denies even if the tool is also on the allowlist', () => {
    const p = policyWith({
      permissionMode: 'yolo',
      toolAllowlist: ['bash'],
      toolBlocklist: ['bash'],
    });
    expect(decideToolPermission(p, 'bash')).toMatchObject({ action: 'deny' });
  });

  it('allowlist bypasses approval in ask mode', () => {
    const p = policyWith({ permissionMode: 'ask', toolAllowlist: ['write_file'] });
    expect(decideToolPermission(p, 'write_file')).toMatchObject({ action: 'allow' });
  });

  it('allowlist bypasses approval for risky tools', () => {
    const p = policyWith({ permissionMode: 'guarded', toolAllowlist: ['delete_file'] });
    expect(decideToolPermission(p, 'delete_file')).toMatchObject({ action: 'allow' });
  });

  it('allowlist bypasses approval in sub-agent-user mode', () => {
    const p = resolveSubAgentPermissionPolicy(
      { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'yolo', toolAllowlist: ['bash'] },
      'user',
    );
    expect(decideToolPermission(p, 'bash')).toMatchObject({ action: 'allow' });
  });

  it('blocklist denies in sub-agent-user mode', () => {
    const p = resolveSubAgentPermissionPolicy(
      { ...DEFAULT_AGENT_SETTINGS, permissionMode: 'yolo', toolBlocklist: ['read_file'] },
      'user',
    );
    expect(decideToolPermission(p, 'read_file')).toMatchObject({ action: 'deny' });
  });

  it('default (no lists) follows the permission mode', () => {
    const p = policyWith({ permissionMode: 'ask', toolAllowlist: [], toolBlocklist: [] });
    expect(decideToolPermission(p, 'bash')).toMatchObject({ action: 'ask' });
  });

  it('interaction tools are always allowed even if blocklisted', () => {
    const p = policyWith({ permissionMode: 'ask', toolBlocklist: ['ask_user'] });
    expect(decideToolPermission(p, 'ask_user')).toMatchObject({ action: 'allow' });
  });

  it('allowlist does not affect tools not on the list', () => {
    const p = policyWith({ permissionMode: 'ask', toolAllowlist: ['read_file'] });
    expect(decideToolPermission(p, 'bash')).toMatchObject({ action: 'ask' });
  });

  it('blocklist does not affect tools not on the list', () => {
    const p = policyWith({ permissionMode: 'yolo', toolBlocklist: ['bash'] });
    expect(decideToolPermission(p, 'read_file')).toMatchObject({ action: 'allow' });
  });

  it('resolveToolPermissionPolicy carries the lists into the policy', () => {
    const p = policyWith({ toolAllowlist: ['bash', 'grep'], toolBlocklist: ['delete_file'] });
    expect(p.toolAllowlist).toEqual(['bash', 'grep']);
    expect(p.toolBlocklist).toEqual(['delete_file']);
  });

  it('resolveToolPermissionPolicy defaults to empty arrays when unset', () => {
    const p = resolveToolPermissionPolicy({
      ...DEFAULT_AGENT_SETTINGS,
      toolAllowlist: undefined as unknown as string[],
      toolBlocklist: undefined as unknown as string[],
    });
    expect(p.toolAllowlist).toEqual([]);
    expect(p.toolBlocklist).toEqual([]);
  });
});

describe('tool allowlist/blocklist integration with ToolRegistry', () => {
  const testTool: Tool = {
    name: 'delete_file',
    description: 'Delete a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    category: 'file-edit',
    run: async (_ctx, call) => ({
      callId: call.id,
      name: 'delete_file',
      output: 'ran',
      isError: false,
      durationMs: 0,
    }),
  };
  const registry = new ToolRegistry();
  registry.register(testTool);

  function ctxWith(overrides: Partial<typeof DEFAULT_AGENT_SETTINGS> = {}): ToolContext {
    const settings = { ...DEFAULT_AGENT_SETTINGS, ...overrides };
    return {
      sessionId: 'allowlist-test',
      workingDirectory: '/tmp/test',
      permissionPolicy: resolveToolPermissionPolicy(settings),
      approvedToolCallIds: new Set(),
      waitForUserInput: async () => 'Reject',
    };
  }

  it('blocklisted tool is denied even in YOLO mode', async () => {
    const ctx = ctxWith({ permissionMode: 'yolo', toolBlocklist: ['delete_file'] });
    const result = await registry.execute(ctx, {
      id: 'call-1',
      name: 'delete_file',
      input: { path: 'example.txt' },
    });
    expect(result.isError).toBe(true);
    expect(result.output).toContain('blocked');
  });

  it('allowlisted tool runs without prompting in ask mode', async () => {
    const ctx = ctxWith({ permissionMode: 'ask', toolAllowlist: ['delete_file'] });
    let prompted = false;
    ctx.waitForUserInput = async () => {
      prompted = true;
      return 'Allow once';
    };
    const result = await registry.execute(ctx, {
      id: 'call-2',
      name: 'delete_file',
      input: { path: 'example.txt' },
    });
    expect(prompted).toBe(false);
    expect(result).toMatchObject({ isError: false, output: 'ran' });
  });
});
