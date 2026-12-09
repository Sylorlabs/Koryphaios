// Subprocess-only fixture: SDK/context mocks must not leak into other providers.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mock } from 'bun:test';
import type { CodebuffClientOptions, RunOptions } from '@codebuff/sdk';
import type { ToolContext } from '../../tools/registry';

const scenario = process.argv[2];
const settingsModule = await import('../../agent-settings');
const settings = {
  ...settingsModule.DEFAULT_AGENT_SETTINGS,
  // Per-tier Ask rules only apply below YOLO, so the rejection scenario runs in
  // the guarded preset.
  permissionMode: scenario === 'rejected' ? ('guarded' as const) : ('yolo' as const),
  toolBlocklist: scenario === 'blocked' ? ['write_file'] : [],
  toolPermissionsByTier:
    scenario === 'rejected' ? { guarded: { allow: [], block: [], ask: ['write_file'] } } : {},
};
mock.module('../../agent-settings', () => ({
  ...settingsModule,
  loadAgentSettingsForSession: (cwd: string, sessionId: string) => {
    assert.equal(cwd, process.env.PROJECT_ROOT);
    assert.equal(sessionId, 'host-session');
    return settings;
  },
}));

let constructorOptions: CodebuffClientOptions;
let runOptions: RunOptions & CodebuffClientOptions;
let invocationOutput: unknown;
let customToolOutput: unknown;
let approvals = 0;
let executions = 0;
let executedContext: ToolContext | undefined;
const calls: string[] = [];
const { ToolRegistry } = await import('../../tools/registry');
const registry = new ToolRegistry();
registry.register({
  name: 'write_file',
  description: 'Fixture write (no filesystem side effects)',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string' } },
  },
  async run(ctx, call) {
    executions++;
    executedContext = ctx;
    return {
      callId: call.id,
      name: call.name,
      output: scenario === 'tool-error' ? 'host tool failed' : 'host-owned write output',
      isError: scenario === 'tool-error',
      durationMs: 0,
    };
  },
});
registry.register({
  name: 'search_notes',
  description: 'Fixture notes search (no store side effects)',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  async run(ctx, call) {
    executions++;
    executedContext = ctx;
    return {
      callId: call.id,
      name: call.name,
      output: `notes-found:${(call.input as { query?: string }).query ?? ''}`,
      isError: false,
      durationMs: 0,
    };
  },
});
mock.module('../../context', () => ({
  getContext: () => ({
    goals: { list: async () => [] },
    tools: {
      execute: async (ctx: ToolContext, call: Parameters<ToolRegistry['execute']>[1]) => {
        calls.push(call.name);
        return registry.execute(ctx, call);
      },
    },
    kory: {
      requestToolApproval: async (sessionId: string) => {
        assert.equal(sessionId, 'host-session');
        approvals++;
        return 'Reject';
      },
    },
  }),
}));
mock.module('../../tools/approval-queue', () => ({
  waitForToolApproval: async (
    _ctx: unknown,
    _call: unknown,
    question: string,
    options: string[],
  ) => {
    const { getContext } = await import('../../context');
    return getContext().kory.requestToolApproval('host-session', question, options);
  },
}));

// The store-agent composition is controlled here: a pinned-looking template
// already extended with the Kory control-plane names, or a failure for the
// fail-closed scenario. The real fetch/extend logic has its own unit tests.
mock.module('../codebuff-base-agent', () => ({
  resolveKoryCodebuffAgent: async () => {
    if (scenario === 'agent-fetch-fails') {
      throw new Error('store returned 503');
    }
    const { KORY_CUSTOM_TOOL_NAMES } = await import('../freebuff');
    return {
      id: 'kory-codebuff-base',
      version: '0.0.16',
      displayName: 'Codebuff Base',
      model: 'pinned/model',
      systemPrompt: 'pinned system prompt',
      instructionsPrompt: 'pinned instructions',
      stepPrompt: 'pinned step',
      toolNames: ['read_files', 'write_file', 'run_terminal_command', ...KORY_CUSTOM_TOOL_NAMES],
      mcpServers: {},
    };
  },
}));

mock.module('@codebuff/sdk', () => ({
  CodebuffClient: class {
    constructor(options: CodebuffClientOptions) {
      constructorOptions = options;
    }
    async run(options: RunOptions & CodebuffClientOptions) {
      runOptions = options;
      assert.ok(existsSync(constructorOptions.cwd!));
      if (scenario === 'throws') throw new Error('SDK transport failed');
      if (scenario === 'error-output')
        return { output: { type: 'error', message: 'store agent failed' } };
      if (scenario !== 'config') {
        invocationOutput = await constructorOptions.overrideTools!.write_file!({
          path: 'result.txt',
          content: 'fixture',
          instructions: 'write fixture',
        });
        // Prove the bridged control-plane tools dispatch through Kory's
        // registry with the same context as the overridden native tools.
        const searchTool = constructorOptions.customToolDefinitions?.find(
          (tool) => tool.toolName === 'kory_search_notes',
        );
        assert.ok(searchTool, 'kory_search_notes must be bridged as a custom tool');
        customToolOutput = await searchTool.execute({ query: 'evidence' });
      }
      return { output: { type: 'lastMessage', value: [] } };
    }
  },
  getCustomToolDefinition: (definition: Record<string, unknown>) => ({
    exampleInputs: [],
    ...definition,
  }),
}));

const { CodebuffProvider, CODEBUFF_BASE_AGENT, CODEBUFF_KORY_TOOLS_NOTE } =
  await import('../codebuff');
const provider = new CodebuffProvider({ name: 'codebuff', apiKey: 'test-codebuff-key' });
const events = [];
const signal = new AbortController().signal;
for await (const event of provider.streamResponse({
  model: CODEBUFF_BASE_AGENT,
  sessionId: 'host-session',
  workingDirectory: process.env.PROJECT_ROOT,
  harnessRole: 'worker',
  interactionMode: scenario === 'plan' ? 'plan' : undefined,
  messages: [{ role: 'user', content: 'Hello' }],
  systemPrompt: 'Host instructions',
  signal,
}))
  events.push(event);

if (scenario === 'agent-fetch-fails') {
  assert.match(
    events.find((event) => event.type === 'error')!.error!,
    /agent composition failed.*503/is,
  );
  assert.equal(
    events.some((event) => event.type === 'complete'),
    false,
    'a turn that cannot compose its agent must never run degraded',
  );
  console.log(`PASS ${scenario}`);
  process.exit(0);
}

assert.equal(constructorOptions!.apiKey, 'test-codebuff-key');
assert.notEqual(constructorOptions!.cwd, process.env.PROJECT_ROOT);
assert.equal(existsSync(constructorOptions!.cwd!), false, 'disposable workspace must be removed');
assert.deepEqual(constructorOptions!.fileFilter!('/secret.txt'), { status: 'blocked' });
assert.equal(runOptions!.signal, signal);
assert.equal(runOptions!.prompt, 'Hello');

// ── The capability contract: object-form pinned agent + bridged Kory tools ──
const agent = runOptions!.agent as {
  id: string;
  version: string;
  systemPrompt: string;
  toolNames: string[];
};
assert.equal(typeof agent, 'object', 'the agent must be the extended pinned template object');
assert.equal(agent.id, 'kory-codebuff-base');
assert.equal(agent.version, '0.0.16');
assert.equal(agent.systemPrompt, 'pinned system prompt', 'upstream prompts are preserved');
for (const required of [
  'read_files',
  'kory_retrieve_note_context',
  'kory_record_work_note',
  'kory_create_note',
  'kory_update_note',
  'kory_link_notes',
  'kory_propose_note_relationship',
  'kory_review_note_relationship',
  'kory_delegate_to_worker',
]) {
  assert.ok(
    agent.toolNames.includes(required),
    `extended toolNames must admit ${required} past the SDK template filter`,
  );
}
const customNames = (constructorOptions!.customToolDefinitions ?? []).map((tool) => tool.toolName);
for (const required of [
  'kory_retrieve_note_context',
  'kory_record_work_note',
  'kory_propose_note_relationship',
]) {
  assert.ok(customNames.includes(required), `customToolDefinitions must bridge ${required}`);
}
assert.equal(
  customNames.every((name) => agent.toolNames.includes(name)),
  true,
  'every bridged custom tool must be admitted by the template toolNames',
);

assert.match(constructorOptions!.knowledgeFiles!['knowledge.md'], /Host instructions/);
assert.ok(constructorOptions!.knowledgeFiles!['knowledge.md'].includes(CODEBUFF_KORY_TOOLS_NOTE));
assert.equal(
  constructorOptions!.knowledgeFiles!['knowledge.md'].includes('unavailable'),
  false,
  'no capability disclaimers may survive in the prompt',
);
assert.equal(
  provider.getModelDiscoveryError()!.includes('unavailable'),
  false,
  'discovery text must not claim Notes are unavailable',
);

if (scenario === 'throws' || scenario === 'error-output') {
  assert.equal(
    events.some((event) => event.type === 'complete'),
    false,
  );
  assert.match(
    events.find((event) => event.type === 'error')!.error!,
    scenario === 'throws' ? /SDK transport failed/ : /store agent failed/,
  );
} else {
  assert.equal(events.at(-1)!.type, 'complete');
  // Plan mode is an interaction posture, not a permission setting: under the
  // YOLO preset a planning turn runs tools exactly like an acting one.
  if (scenario === 'allow' || scenario === 'plan' || scenario === 'tool-error') {
    assert.equal(executions, 2, 'both the override and the custom tool reach the registry');
    assert.equal(executedContext!.sessionId, 'host-session');
    assert.equal(executedContext!.agentId, 'codebuff:worker');
    assert.equal(executedContext!.activeProvider, 'codebuff');
    assert.equal(executedContext!.workingDirectory, process.env.PROJECT_ROOT);
    assert.match(
      JSON.stringify(invocationOutput),
      scenario === 'tool-error' ? /host tool failed/ : /host-owned write output/,
    );
    assert.match(
      JSON.stringify(customToolOutput),
      /notes-found:evidence/,
      'the bridged notes tool dispatches through Kory permission routing',
    );
  } else if (scenario !== 'config') {
    // write_file is denied before reaching its handler, but the read-only
    // notes search legitimately executes — block/ask gates never block reads.
    assert.equal(executions, 1, 'only the denied write must be stopped before its handler');
    assert.deepEqual(calls, ['write_file', 'search_notes']);
    assert.match(JSON.stringify(invocationOutput), /blocked|disabled|denied|reject/i);
    assert.match(
      JSON.stringify(customToolOutput),
      /notes-found:evidence/,
      'read-only notes tools stay available in every permission posture',
    );
  }
}
assert.equal(approvals, scenario === 'rejected' ? 1 : 0);
console.log(`PASS ${scenario}`);
