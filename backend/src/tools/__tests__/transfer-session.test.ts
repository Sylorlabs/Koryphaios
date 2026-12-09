import { beforeEach, expect, test } from 'bun:test';
import { TransferSessionTool, type TransferDeviceClient } from '../devices';
import { buildSessionHandoff } from '../../devices/session-handoff';
import { setContext, type AppContext } from '../../context';
import type { ToolContext } from '../registry';

type Call = { operation: string; input: Record<string, unknown> };

function fakeClient(
  handlers: Partial<Record<string, (input: Record<string, unknown>) => unknown>>,
): { client: TransferDeviceClient; calls: Call[] } {
  const calls: Call[] = [];
  const client: TransferDeviceClient = {
    initialize: async () => {},
    rpc: async (_deviceId, operation, input = {}) => {
      calls.push({ operation, input });
      const handler = handlers[operation];
      if (!handler) throw new Error(`unexpected device operation ${operation}`);
      return handler(input);
    },
  };
  return { client, calls };
}

let created: Array<{ id: string; title: string; workingDirectory?: string }>;
let turns: Array<{ sessionId: string; userMessage: string }>;
const transcript = [
  { role: 'user', content: 'Build the release' },
  { role: 'assistant', content: 'Compiling now' },
];

beforeEach(() => {
  created = [];
  turns = [];
  setContext({
    sessions: {
      getActive: async (id: string) => ({
        id,
        title: 'Release build',
        workingDirectory: '/tmp/workspace',
      }),
      create: async (_user: string, title: string, _model: unknown, workingDirectory: string) => {
        const chat = { id: `local-${created.length + 1}`, title, workingDirectory };
        created.push(chat);
        return chat;
      },
    },
    // getRecent is newest-first, like the store.
    messages: { getRecent: async () => [...transcript].reverse() },
    kory: {
      startSessionTurn: async (input: { sessionId: string; userMessage: string }) => {
        turns.push(input);
        return { accepted: true, runId: 'run-1', completion: Promise.resolve() };
      },
    },
  } as unknown as AppContext);
});

function context(policy?: unknown): ToolContext {
  return {
    callerRole: 'manager',
    agentId: 'kory-manager',
    sessionId: 'local-chat',
    ...(policy ? { permissionPolicy: policy } : {}),
  } as unknown as ToolContext;
}

test('moves this session to a linked computer with the transcript as its first turn', async () => {
  const { client, calls } = fakeClient({
    workspaces: () => [{ id: 'ws-1', name: 'repo' }],
    create_chat: () => ({
      id: 'remote-1',
      title: 'Release build (moved)',
      deviceName: 'Build server',
      workspaceName: 'repo',
    }),
    prompt: () => ({ accepted: true, runId: 'run-9' }),
  });
  const result = await new TransferSessionTool(client).run(context(), {
    id: 'call-1',
    name: 'transfer_session',
    input: { direction: 'to_device', deviceId: 'dev-1', instruction: 'Finish the build.' },
  });

  expect(result.isError).toBe(false);
  expect(result.output).toContain('Transferred session to "Build server (repo)".');
  expect(result.output).toContain('keeps running if this machine quits');
  expect(calls.map((call) => call.operation)).toEqual(['workspaces', 'create_chat', 'prompt']);

  const create = calls.find((call) => call.operation === 'create_chat')!.input;
  expect(create.title).toBe('Release build (moved)');
  expect(create.workspaceId).toBe('ws-1');
  expect(create.delegation).toMatchObject({ placement: 'stay', sourceSessionId: 'local-chat' });

  const prompt = calls.find((call) => call.operation === 'prompt')!.input;
  expect(prompt.sessionId).toBe('remote-1');
  const handoff = String(prompt.content);
  expect(handoff).toContain('User: Build the release');
  expect(handoff).toContain('Assistant: Compiling now');
  expect(handoff.indexOf('User: Build the release')).toBeLessThan(
    handoff.indexOf('Assistant: Compiling now'),
  );
  expect(handoff).toContain('Finish the build.');
});

test('a blocked transfer never reaches the other computer', async () => {
  const { client, calls } = fakeClient({});
  const result = await new TransferSessionTool(client).run(
    context({ mode: 'guarded', toolBlocklist: ['transfer_session'] }),
    {
      id: 'call-2',
      name: 'transfer_session',
      input: { direction: 'to_device', deviceId: 'dev-1' },
    },
  );

  expect(result.isError).toBe(true);
  expect(result.output).toContain('blocked');
  expect(calls).toHaveLength(0);
});

test('an ask-tier policy surfaces the approval instead of moving silently', async () => {
  // The pipeline owns the prompt; this asserts the decision the tool reads.
  const { decideToolPermission, resolveToolPermissionPolicy } =
    await import('../permission-policy');
  const { DEFAULT_AGENT_SETTINGS } = await import('../../agent-settings');
  expect(
    decideToolPermission(
      resolveToolPermissionPolicy({ ...DEFAULT_AGENT_SETTINGS, permissionMode: 'ask' }),
      'transfer_session',
    ).action,
  ).toBe('ask');
});

test('brings a remote session back with its transcript and continues it here', async () => {
  const { client } = fakeClient({
    snapshot: () => ({
      chat: { id: 'remote-1', title: 'Fan-out A', deviceName: 'Build server' },
      messages: [
        { role: 'user', content: 'Remote ask' },
        { role: 'assistant', content: 'Remote answer' },
      ],
    }),
  });
  const result = await new TransferSessionTool(client).run(context(), {
    id: 'call-3',
    name: 'transfer_session',
    input: { direction: 'to_this_machine', deviceId: 'dev-1', sessionId: 'remote-1' },
  });

  expect(result.isError).toBe(false);
  expect(result.output).toContain('Transferred session from "Build server" back to this machine.');
  expect(result.output).toContain('collect_work');
  expect(created[0]!.title).toBe('Fan-out A (from Build server)');
  expect(created[0]!.workingDirectory).toBe('/tmp/workspace');
  expect(turns[0]!.sessionId).toBe('local-1');
  expect(turns[0]!.userMessage).toContain('Remote ask');
  expect(turns[0]!.userMessage).toContain('Remote answer');
});

test('the handoff keeps the newest turns and says how many it dropped', () => {
  const many = Array.from({ length: 60 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: `turn ${index} ${'x'.repeat(200)}`,
  }));
  const handoff = buildSessionHandoff({
    title: 'Long chat',
    fromDeviceName: 'Mac',
    messages: many,
  });

  expect(handoff).toContain('20 older messages omitted');
  expect(handoff).toContain('turn 59');
  expect(handoff).not.toContain('User: turn 0 ');
  expect(handoff).toContain('Re-inspect the workspace before acting');
});
