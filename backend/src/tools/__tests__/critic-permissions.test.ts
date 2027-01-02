import { expect, mock, test } from 'bun:test';
import { DEFAULT_AGENT_SETTINGS } from '../../agent-settings';
import { ToolRegistry, deriveToolContext, type ToolContext } from '../registry';
import { resolveToolPermissionPolicy } from '../permission-policy';
import { canonicalizePath } from '../../runtime/platform';

function registryWithBash(
  run = mock(async (_ctx: unknown, call: { id: string }) => ({
    callId: call.id,
    name: 'bash',
    output: 'executed',
    isError: false,
    durationMs: 0,
  })),
) {
  const registry = new ToolRegistry();
  registry.register({ name: 'bash', description: 'test', inputSchema: {}, run });
  return { registry, run };
}

function criticCtx(
  permissionMode: 'yolo' | 'guarded' | 'ask' | 'edits' | 'custom',
  requestToolApproval: (call: never, reason: string) => Promise<boolean>,
  overrides: Partial<typeof DEFAULT_AGENT_SETTINGS> = {},
  toolAsklist: string[] = [],
): ToolContext {
  return {
    sessionId: 'review',
    workingDirectory: process.cwd(),
    callerRole: 'critic',
    permissionPolicy: {
      ...resolveToolPermissionPolicy({
        ...DEFAULT_AGENT_SETTINGS,
        ...overrides,
        permissionMode,
      }),
      toolAsklist,
    },
    requestToolApproval,
    approvedToolCallIds: new Set<string>(),
  };
}

test.each(['yolo', 'guarded'] as const)(
  'routine Critic commands do not prompt in %s',
  async (permissionMode) => {
    const { registry, run } = registryWithBash();
    const approve = mock(async () => false);
    const result = await registry.execute(criticCtx(permissionMode, approve), {
      id: 'routine',
      name: 'bash',
      input: { command: 'bun test' },
    });
    expect(result.isError).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(approve).not.toHaveBeenCalled();
  },
);

test.each(['ask', 'edits', 'custom'] as const)(
  'routine Critic commands follow the prompting preset in %s',
  async (permissionMode) => {
    const { registry, run } = registryWithBash();
    const approve = mock(async () => false);
    const ctx = criticCtx(permissionMode, approve);
    const call = { id: 'same-id', name: 'bash', input: { command: 'bun test' } };
    expect((await registry.execute(ctx, call)).isError).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect(approve).toHaveBeenCalledWith(call, expect.any(String));
    approve.mockImplementation(async () => true);
    expect((await registry.execute(ctx, call)).isError).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
  },
);

test('Guarded and YOLO both preserve explicit Critic Ask while fresh YOLO remains automatic', async () => {
  const { registry, run } = registryWithBash();
  const approve = mock(async () => true);
  const call = { id: 'risky', name: 'bash', input: { command: 'bun test' } };

  expect((await registry.execute(criticCtx('guarded', approve, {}, ['bash']), call)).isError).toBe(
    false,
  );
  expect(approve).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledTimes(1);

  approve.mockClear();
  expect((await registry.execute(criticCtx('yolo', approve, {}, ['bash']), call)).isError).toBe(
    false,
  );
  expect(approve).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledTimes(2);
});

test('explicit blocks prevent a Critic request from reaching the approver', async () => {
  const { registry, run } = registryWithBash();
  const approve = mock(async () => true);
  const result = await registry.execute(criticCtx('yolo', approve, { toolBlocklist: ['bash'] }), {
    id: 'blocked',
    name: 'bash',
    input: { command: 'bun test' },
  });
  expect(result.isError).toBe(true);
  expect(approve).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

test('derived review contexts honor a block added while approval is pending', async () => {
  const { registry, run } = registryWithBash();
  let policy = {
    ...resolveToolPermissionPolicy({
      ...DEFAULT_AGENT_SETTINGS,
      permissionMode: 'guarded',
    }),
    toolAsklist: ['bash'],
  };
  let release!: (approved: boolean) => void;
  let entered!: () => void;
  const approvalEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const root = canonicalizePath(process.cwd());
  const ctx: ToolContext = {
    sessionId: 'review',
    workingDirectory: root,
    callerRole: 'critic',
    requiredWorkspaceRoot: root,
    reviewWorkspaceRoot: root,
    get permissionPolicy() {
      return policy;
    },
    requestToolApproval: async () => {
      entered();
      return new Promise<boolean>((resolve) => {
        release = resolve;
      });
    },
  };
  const specialist = deriveToolContext(ctx, { agentId: 'review-specialist' });
  const scoped = deriveToolContext(specialist, { signal: new AbortController().signal });
  const result = registry.execute(scoped, {
    id: 'revoked',
    name: 'bash',
    input: { command: 'bun test' },
  });
  await approvalEntered;
  policy = resolveToolPermissionPolicy({
    ...DEFAULT_AGENT_SETTINGS,
    permissionMode: 'guarded',
    toolBlocklist: ['bash'],
  });
  release(true);
  expect((await result).isError).toBe(true);
  expect(run).not.toHaveBeenCalled();
  expect(scoped.approvedToolCallIds?.has('revoked')).not.toBe(true);
});
