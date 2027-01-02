import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AcpClientOptions } from '../acp/client';
import { DEFAULT_CLI_REAP_TIMEOUT_MS, DEFAULT_CLI_TERM_GRACE_MS } from '../terminate-child';
import {
  OpenCodeAcpClient,
  decideAcpPermission,
  pickAcpPermissionOption,
  mapSessionUpdate,
  type AcpSessionEvent,
} from '../opencode-acp';

/** A minimal fake ACP agent used to exercise the client's request/response and
 *  notification plumbing deterministically. It speaks raw NDJSON JSON-RPC 2.0. */
const FAKE_AGENT = String.raw`
const readline = require('readline');
const statePath = process.env.FAKE_ACP_STATE;
let permissionObserved = null;
const sessions = new Map();
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

function configOptions(model, effort, mode) {
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
      options: [{ value: 'opencode/test-model', name: 'Test Model' }] },
    { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: effort,
      options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'default', name: 'Default' }] },
    { id: 'mode', name: 'Session Mode', category: 'mode', type: 'select', currentValue: mode,
      options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }] },
  ];
}
function record(name, value) {
  try { require('fs').writeFileSync(statePath, JSON.stringify({ ...readState(), [name]: value })); } catch {}
}
function readState() {
  try { return JSON.parse(require('fs').readFileSync(statePath, 'utf8')); } catch { return {}; }
}

rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'session/update') return; // client never sends this
  const id = msg.id;
  const method = msg.method;
  const params = msg.params || {};

  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1,
      agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true },
        mcpCapabilities: { http: true, sse: false }, sessionCapabilities: { close: {} } } } });
    return;
  }
  if (method === 'session/new') {
    record('mcpServers', params.mcpServers);
    record('cwd', params.cwd);
    sessions.set('ses_fake', { model: 'opencode/test-model', effort: 'default', mode: 'build' });
    send({ jsonrpc: '2.0', id, result: { sessionId: 'ses_fake', configOptions: configOptions('opencode/test-model', 'default', 'build') } });
    return;
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'model' && params.value === 'missing') {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown model' } });
      return;
    }
    const s = sessions.get(params.sessionId) || { model: 'opencode/test-model', effort: 'default', mode: 'build' };
    s[params.configId] = params.value;
    sessions.set(params.sessionId, s);
    record('config:' + params.configId, params.value);
    send({ jsonrpc: '2.0', id, result: { configOptions: configOptions(s.model, s.effort, s.mode) } });
    return;
  }
  if (method === 'session/prompt') {
    const text = (params.prompt || []).filter((b) => b.type === 'text').map((b) => b.text).join(' ');
    const emit = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update } });
    if (text.includes('trigger-permission')) {
      send({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'perm1', name: 'shell', title: 'rm -rf /', kind: 'execute', status: 'pending' },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
        ],
      } });
      // Wait for the client's permission response before finishing the turn.
      const onPermLine = (line2) => {
        try {
          const resp = JSON.parse(line2);
          if (String(resp.id) === '9001') {
            record('permissionOutcome', resp.result);
            emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'permission-answer:' + JSON.stringify(resp.result) } });
            send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } } });
            // Stay alive for session/close; the client disposes the session.
            return;
          }
        } catch {}
      };
      rl.on('line', onPermLine);
      return;
    }
    emit({ sessionUpdate: 'agent_message_chunk', messageId: 'msg1', content: { type: 'text', text: 'hello' } });
    emit({ sessionUpdate: 'agent_message_chunk', messageId: 'msg1', content: { type: 'text', text: ' world' } });
    emit({ sessionUpdate: 'tool_call', toolCallId: 'tc1', name: 'write', title: 'write', kind: 'edit', status: 'pending', rawInput: {} });
    emit({ sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed', kind: 'edit', title: 'write',
      rawInput: { path: '/tmp/fake.txt', content: 'hi' },
      content: [{ type: 'content', content: { type: 'text', text: 'Created file successfully' } }],
      rawOutput: { metadata: { truncated: false } } });
    emit({ sessionUpdate: 'usage_update', used: 321, size: 1000, cost: { amount: 0.01, currency: 'USD' } });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 23, totalTokens: 123, thoughtTokens: 0 } } });
    return;
  }
  if (method === 'session/cancel') {
    record('cancel', true);
    return; // notification: no response
  }
  if (method === 'session/close') {
    send({ jsonrpc: '2.0', id, result: {} });
    process.exit(0);
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
});
`;

describe('OpenCode ACP client', () => {
  let dir: string;
  let statePath: string;
  let scriptPath: string;
  let client: OpenCodeAcpClient | null = null;
  let childClosed: Promise<void> | null = null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kory-opencode-acp-fake-'));
    statePath = join(dir, 'state.json');
    scriptPath = join(dir, 'fake-acp.cjs');
    writeFileSync(scriptPath, FAKE_AGENT);
    writeFileSync(statePath, '{}');
    client = null;
    childClosed = null;
  });

  afterEach(async () => {
    try {
      await client?.disconnect();
    } finally {
      if (client) {
        // disconnect() intentionally schedules bounded termination in the
        // background. The fixture owns this real child's cwd, so wait for
        // the actual close event (process exit and stdio closed) before rm.
        if (!childClosed) throw new Error('ACP fixture did not observe its child');
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            childClosed,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error('ACP fixture child did not close after disconnect')),
                DEFAULT_CLI_TERM_GRACE_MS + DEFAULT_CLI_REAP_TIMEOUT_MS + 1_000,
              );
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      // A bounded filesystem retry allows Windows to finish releasing handles.
      // Exhausted retries still throw; never treat a leftover fixture as clean.
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      expect(existsSync(dir)).toBe(false);
    }
  });

  const readState = () => JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
  const spawnFake = () => {
    // OpenCodeAcpClient forwards the existing shared AcpClientOptions into
    // the real transport. Observe its actual child without substituting spawn.
    const options: AcpClientOptions = {
      command: process.execPath,
      args: [scriptPath],
      cwd: dir,
      env: { ...process.env, FAKE_ACP_STATE: statePath },
      onChildSpawn(child) {
        childClosed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      },
    };
    return new OpenCodeAcpClient(options);
  };

  it('handshakes, creates a session with an MCP server, and negotiates config', async () => {
    client = spawnFake();
    const init = await client.connect();
    expect(init.protocolVersion).toBe(1);
    expect(init.agentCapabilities?.promptCapabilities?.image).toBe(true);

    const session = await client.newSession({
      cwd: dir,
      mcpServers: [
        {
          name: 'kory',
          command: 'node',
          args: ['/path/to/kory-mcp-bridge.ts', '--provider', 'opencode'],
          env: { KORY_BACKEND_URL: 'http://127.0.0.1:3001', KORY_BRIDGE_AUTH_FILE: '/tmp/grant' },
        },
      ],
    });
    expect(session.sessionId).toBe('ses_fake');
    expect(readState().cwd).toBe(dir);
    // ACP env is a list of {name, value} pairs.
    const servers = readState().mcpServers as Array<{
      name: string;
      env: Array<{ name: string; value: string }>;
    }>;
    expect(servers).toHaveLength(1);
    expect(servers![0]!.name).toBe('kory');
    expect(servers![0]!.env).toContainEqual({ name: 'KORY_BRIDGE_AUTH_FILE', value: '/tmp/grant' });

    const afterModel = await client.setConfigOption('ses_fake', 'model', 'opencode/test-model');
    expect(afterModel.find((o) => o.id === 'model')?.currentValue).toBe('opencode/test-model');
    const afterPlan = await client.setConfigOption('ses_fake', 'mode', 'plan');
    expect(afterPlan.find((o) => o.id === 'mode')?.currentValue).toBe('plan');
  });

  it('streams events, answers permission requests, and settles with usage', async () => {
    client = spawnFake();
    await client.connect();
    await client.newSession({ cwd: dir });

    const events: AcpSessionEvent[] = [];
    const result = await client.prompt(
      'ses_fake',
      [{ type: 'text', text: 'trigger-permission please' }],
      (event) => events.push(event),
    );
    expect(result.stopReason).toBe('end_turn');
    expect(result.usage?.totalTokens).toBe(10);
    // The fake agent observed a reject outcome (Kory vetoes mutating kinds).
    expect(readState().permissionOutcome).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject_once' },
    });
    expect(events.some((event) => event.type === 'agent_message_chunk')).toBe(true);
  });

  it('maps a full turn into ordered session events', async () => {
    client = spawnFake();
    await client.connect();
    await client.newSession({ cwd: dir });

    const events: AcpSessionEvent[] = [];
    const result = await client.prompt('ses_fake', [{ type: 'text', text: 'say hello' }], (event) =>
      events.push(event),
    );
    expect(result.stopReason).toBe('end_turn');
    expect(result.usage).toMatchObject({ inputTokens: 100, outputTokens: 23, totalTokens: 123 });

    const kinds = events.map((event) => event.type);
    expect(kinds.filter((kind) => kind === 'agent_message_chunk')).toEqual([
      'agent_message_chunk',
      'agent_message_chunk',
    ]);
    expect(kinds).toContain('tool_call');
    expect(kinds).toContain('tool_call_update');
    expect(kinds).toContain('usage_update');

    const usage = events.find((event) => event.type === 'usage_update');
    expect(usage && usage.type === 'usage_update' && usage.used).toBe(321);
    expect(usage && usage.type === 'usage_update' && usage.size).toBe(1000);

    const completed = events.find(
      (event) => event.type === 'tool_call_update' && event.status === 'completed',
    );
    expect(completed && completed.type === 'tool_call_update' && completed.rawInput).toEqual({
      path: '/tmp/fake.txt',
      content: 'hi',
    });
  });

  it('rejects the unknown model set with an error', async () => {
    client = spawnFake();
    await client.connect();
    const session = await client.newSession({ cwd: dir });
    // Observe the real rejection outside the asynchronous expectation matcher.
    const error = await client.setConfigOption(session.sessionId, 'model', 'missing').then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('Expected the ACP request to reject');
    expect(error.message).toBe('Unknown model');
    expect(readState()['config:model']).toBeUndefined();
  });
});

describe('ACP permission decisions', () => {
  it('decides permission requests fail-closed for mutating kinds', () => {
    const mutating = ['edit', 'delete', 'move', 'execute', 'write', 'bash'];
    for (const kind of mutating) {
      expect(decideAcpPermission({ sessionId: 's', toolCall: { kind } }).action).toBe('reject');
    }
    const readLike = ['read', 'search', 'fetch', 'think', 'other', 'switch_mode'];
    for (const kind of readLike) {
      expect(decideAcpPermission({ sessionId: 's', toolCall: { kind } }).action).toBe('allow');
    }
    // Missing kind → treated as opaque 'other', which stays allowed so bridged
    // code-mode MCP calls are not silently jammed; the bridge enforces authz.
    expect(decideAcpPermission({ sessionId: 's', toolCall: {} }).action).toBe('allow');
  });

  it('picks the correct option for a decision', () => {
    const options = [
      { optionId: 'allow_once', kind: 'allow_once' },
      { optionId: 'reject_once', kind: 'reject_once' },
    ];
    expect(pickAcpPermissionOption({ action: 'allow' }, options)).toEqual({
      optionId: 'allow_once',
    });
    expect(pickAcpPermissionOption({ action: 'reject' }, options)).toEqual({
      optionId: 'reject_once',
    });
    expect(pickAcpPermissionOption({ action: 'reject' }, [])).toEqual({ cancelled: true });
  });
});

describe('mapSessionUpdate', () => {
  it('uses the inference tool name when no mediated destination exists', () => {
    // Real Devin rows: mcp_list_tools carries only server_name in rawInput and
    // cognition.ai/inferenceToolName in _meta. Without the fallback the feed
    // showed an empty tool name.
    expect(
      mapSessionUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'mcp_list_tools:0#abc',
        title: 'Listed MCP tools for kory',
        rawInput: { server_name: 'kory' },
        _meta: { 'cognition.ai/inferenceToolName': 'mcp_list_tools' },
      }),
    ).toMatchObject({ type: 'tool_call', name: 'mcp_list_tools' });
  });

  it('keeps the dispatcher identity so downstream unwrap recovers the destination', () => {
    expect(
      mapSessionUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        rawInput: { server_name: 'kory', tool_name: 'kory__bash', arguments: {} },
        _meta: {
          'cognition.ai/inferenceToolName': 'mcp_call_tool',
          'cognition.ai/toolName': 'mcp__kory__kory__bash',
        },
      }),
    ).toMatchObject({ name: 'mcp_call_tool' });
  });

  it('maps message and thought chunks', () => {
    expect(
      mapSessionUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hi' },
      }),
    ).toEqual({ type: 'agent_message_chunk', text: 'hi' });
    expect(
      mapSessionUpdate({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'hmm' },
      }),
    ).toEqual({ type: 'agent_thought_chunk', text: 'hmm' });
  });

  it('drops empty chunks', () => {
    expect(
      mapSessionUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
      }),
    ).toBeNull();
  });

  it('maps tool calls with locations and preserves update fields', () => {
    const call = mapSessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc',
      name: 'write',
      kind: 'edit',
      status: 'pending',
      locations: [{ path: '/tmp/x' }, 'junk'],
    });
    expect(call).toMatchObject({
      type: 'tool_call',
      toolCallId: 'tc',
      name: 'write',
      kind: 'edit',
    });

    const update = mapSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc',
      status: 'completed',
      rawOutput: { exit: 0 },
      content: [{ type: 'content', content: { type: 'text', text: 'done' } }],
    });
    expect(update).toMatchObject({
      type: 'tool_call_update',
      toolCallId: 'tc',
      status: 'completed',
    });
  });

  it('maps usage updates and unknown kinds without throwing', () => {
    expect(
      mapSessionUpdate({
        sessionUpdate: 'usage_update',
        used: 10,
        size: 100,
        cost: { amount: 0, currency: 'USD' },
      }),
    ).toEqual({ type: 'usage_update', used: 10, size: 100, cost: { amount: 0, currency: 'USD' } });
    expect(mapSessionUpdate({ sessionUpdate: 'plan' })).toEqual({
      type: 'unknown',
      sessionUpdate: 'plan',
    });
  });
});
