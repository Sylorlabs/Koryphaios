import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildDevinAcpInstructions,
  buildDevinAcpPromptBlocks,
  runDevinAcpTurn,
  type DevinAcpTurnOutcome,
} from '../devin-acp';
import type { ProviderEvent } from '../types';
import { DevinProvider } from '../devin';
import { startCatalogRefresh, stopCatalogRefresh } from '../catalog-refresh';
import type { DevinModelOptions } from '../devin-model-options';
import { FAKE_ACP_AGENT_SOURCE } from './acp-fake-agent';

let dir: string;
let scriptPath: string;
let statePath: string;
const fixtureChildClosures = new Set<Promise<void>>();

function observeFixtureChild(child: ChildProcess): void {
  fixtureChildClosures.add(
    new Promise<void>((resolve) => {
      child.once('close', () => resolve());
    }),
  );
}

async function awaitFixtureChildrenClosed(): Promise<void> {
  while (fixtureChildClosures.size > 0) {
    const pending = [...fixtureChildClosures];
    await Promise.all(pending);
    for (const closed of pending) fixtureChildClosures.delete(closed);
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'kory-devin-acp-test-'));
  scriptPath = join(dir, 'fake-devin-acp.cjs');
  statePath = join(dir, 'state.json');
  writeFileSync(scriptPath, FAKE_ACP_AGENT_SOURCE);
});

// The ACP turn may finish before its fire-and-forget child termination closes
// the process and stdio handles. Await the actual owned children outside the
// functional turn timing assertions before the next test reuses state or cleanup.
afterEach(awaitFixtureChildrenClosed);
afterAll(async () => {
  await awaitFixtureChildrenClosed();
  rmSync(dir, { recursive: true, force: true });
});

function resetState() {
  writeFileSync(statePath, '{}');
}

function readState(): Record<string, any> {
  return JSON.parse(readFileSync(statePath, 'utf8'));
}

async function collectOutcome(
  gen: AsyncGenerator<ProviderEvent, DevinAcpTurnOutcome, void>,
): Promise<{ events: ProviderEvent[]; outcome: DevinAcpTurnOutcome }> {
  const events: ProviderEvent[] = [];
  while (true) {
    const step = await gen.next();
    if (step.done) return { events, outcome: step.value };
    events.push(step.value);
  }
}

function turn(
  extraEnv: Record<string, string> = {},
  extraTurn: Partial<Parameters<typeof runDevinAcpTurn>[0]> = {},
) {
  resetState();
  let observedChildren = 0;
  return collectOutcome(
    runDevinAcpTurn({
      command: process.execPath,
      args: [scriptPath],
      cwd: dir,
      env: {
        ...process.env,
        FAKE_ACP_STATE: statePath,
        ...extraEnv,
      },
      promptBody: 'User: do the thing',
      systemPrompt: 'SYSTEM_MARKER',
      mcpServers: [
        {
          name: 'kory',
          command: process.execPath,
          args: ['bridge.js'],
          env: { KORY_BRIDGE_AUTH_FILE: '/private/grant.json' },
        },
      ],
      korySessionId: 'sess-devin-acp-test',
      ...extraTurn,
      onChildSpawn: (child) => {
        observeFixtureChild(child);
        observedChildren++;
        extraTurn.onChildSpawn?.(child);
      },
    }),
  ).then((result) => {
    expect(observedChildren).toBe(1);
    return result;
  });
}

describe('runDevinAcpTurn', () => {
  it('declines a discovery-only model before submitting the prompt', async () => {
    const { events, outcome } = await turn(
      { FAKE_ACP_MODELS: 'swe-2-flash-medium,swe-1-6-slow' },
      { requestedModel: 'claude-opus-5-5-medium' },
    );

    expect(outcome).toBe('terminal');
    expect(events).toEqual([
      { type: 'error', error: expect.stringContaining('no longer offers the selected model') },
    ]);
    expect(readState().prompt).toBeUndefined();
    expect(readState().config).toBeUndefined();
  });

  it('replaces a downgraded account selector before the failed turn returns and ignores older results', async () => {
    const paid = 'claude-opus-5-5-medium';
    const free = ['swe-2-flash-medium', 'swe-1-6-slow'];
    const source = { key: 'fixture', login: { revision: 'one' } };
    const offered = [paid, ...free].map((id) => ({ id, name: id, contextWindow: 262144 }));
    const baseline = offered.map((m) => ({ ...m, provider: 'devin', apiModelId: m.id }));
    const snapshot = { revision: 'one', offered, models: baseline, checkedAt: Date.now() };
    const provider = new DevinProvider({ name: 'devin', disabled: false });
    // Exercise the adapter's actual snapshot/selection and the real ACP subprocess
    // with a known cached entitlement and a synthetic selector on the next login.
    Object.assign(provider, {
      modelSource: () => source,
      catalogs: new Map([['fixture', snapshot]]),
    });
    const adapter = provider as unknown as {
      observeSelector(
        input: typeof source,
        models: typeof baseline,
        options: DevinModelOptions['models'],
      ): void;
    };
    const changes: string[][] = [];
    const registry = { get: () => provider, listModelCatalogRefreshTargets: () => [] };
    const result = await turn(
      { FAKE_ACP_MODELS: free.join(',') },
      {
        requestedModel: paid,
        onModelOptions: (options) => {
          startCatalogRefresh(registry as never, {
            onCatalogsChanged: (names) => changes.push(names),
          });
          try {
            adapter.observeSelector(source, baseline, options);
            // An older overlapping turn completed later with the former offer.
            adapter.observeSelector(source, baseline, offered);
          } finally {
            stopCatalogRefresh();
          }
        },
      },
    );
    expect(result.events[0]?.type).toBe('error');
    expect(readState().prompt).toBeUndefined();
    expect(changes).toEqual([['devin']]);
    expect(provider.listModels().map((m) => m.id)).toEqual(free);
    expect(provider.listModels()[0]?.contextWindow).toBe(262144);
  });

  it('runs an offered model only after the session confirms the exact selection', async () => {
    const { events, outcome } = await turn(
      { FAKE_ACP_MODELS: 'swe-2-flash-medium,swe-1-6-slow', FAKE_ACP_ACK_MODEL: '1' },
      { requestedModel: 'swe-1-6-slow' },
    );

    expect(outcome).toBe('terminal');
    expect(events.at(-1)).toEqual({ type: 'complete', finishReason: 'end_turn' });
    expect(readState().config).toEqual({ model: 'swe-1-6-slow' });
    expect(readState().prompt).toBeDefined();
  });

  it('stops before the prompt when Devin does not confirm the requested model', async () => {
    const selectors: string[][] = [];
    const { events, outcome } = await turn(
      { FAKE_ACP_MODELS: 'swe-2-flash-medium,swe-1-6-slow' },
      {
        requestedModel: 'swe-1-6-slow',
        onModelOptions: (alternatives) => selectors.push(alternatives.map((option) => option.id)),
      },
    );
    expect(selectors).toEqual([['swe-2-flash-medium']]);

    expect(outcome).toBe('terminal');
    expect(events).toEqual([
      { type: 'error', error: expect.stringContaining('did not confirm the selected model') },
    ]);
    expect(readState().prompt).toBeUndefined();
  });

  it('accumulates per-request billing samples and dedupes Devin usage doublets', async () => {
    const { events, outcome } = await turn({ FAKE_ACP_DEVIN_USAGE: '1' });

    expect(outcome).toBe('terminal');
    const usage = events.filter((event) => event.type === 'usage_update');
    // Two inference requests, each reported as an identical wire pair: the
    // subagent_context shadow frames must not reach consumers.
    expect(usage).toHaveLength(2);
    expect(usage[0]).toMatchObject({
      tokensIn: 15071,
      tokensOut: 271,
      usagePrecision: 'provider-reported',
      estimated: false,
      billingUsageSamples: [{ tokensIn: 14800, tokensOut: 271 }],
    });
    expect(usage[1]).toMatchObject({
      tokensIn: 15405,
      tokensOut: 305,
      billingUsageSamples: [
        { tokensIn: 14800, tokensOut: 271 },
        { tokensIn: 15100, tokensOut: 305 },
      ],
    });
  });

  it('streams standard ACP events and prepends instructions when native systemPrompt is not advertised', async () => {
    const { events, outcome } = await turn({ FAKE_ACP_KORY_PERMISSION: '1' });

    expect(outcome).toBe('terminal');
    expect(events.some((event) => event.type === 'thinking_delta')).toBe(true);
    expect(
      events
        .filter((event) => event.type === 'content_delta')
        .map((event: any) => event.content)
        .join(''),
    ).toContain('Hello from fake agent');
    expect(events.at(-1)).toEqual({ type: 'complete', finishReason: 'end_turn' });

    const state = readState();
    expect(state.newSession.cwd).toBe(dir);
    expect(state.newSession.systemPrompt).toBeUndefined();
    expect(state.newSession.mcpServers[0].name).toBe('kory');
    expect(state.newSession.mcpServers[0].env).toContainEqual({
      name: 'KORY_BRIDGE_AUTH_FILE',
      value: '/private/grant.json',
    });

    const promptText = state.prompt
      .filter((block: any) => block.type === 'text')
      .map((block: any) => block.text)
      .join('\n');
    expect(promptText).toContain('SYSTEM_MARKER');
    expect(promptText).toContain('mcp_call_tool');
    expect(promptText).toContain('User: do the thing');

    // Devin reports its MCP dispatcher as kind=execute. That must not cause the
    // bridge-only veto to reject the mediated kory tool it exists to allow.
    expect(state.koryPermission.outcome).toEqual({ outcome: 'selected', optionId: 'allow-once' });
    const koryTool = events.find(
      (event) => event.type === 'tool_executed' && (event as any).toolCallId === 't-kory',
    ) as any;
    expect(koryTool).toMatchObject({
      toolName: 'mcp__kory__kory__bash',
      toolInput: '{"command":"echo hi"}',
      toolOutput: 'hi',
      isError: false,
    });
  });

  it('uses native append-mode systemPrompt only when the handshake advertises it', async () => {
    const { outcome } = await turn({ FAKE_ACP_SYSTEMPROMPT: '1' });
    expect(outcome).toBe('terminal');

    const state = readState();
    expect(state.newSession.systemPrompt.mode).toBe('append');
    expect(state.newSession.systemPrompt.content[0].text).toContain('SYSTEM_MARKER');
    expect(state.newSession.systemPrompt.content[0].text).toContain('mcp_call_tool');
    const promptText = state.prompt.map((block: any) => block.text).join('\n');
    expect(promptText).toContain('User: do the thing');
    expect(promptText).not.toContain('SYSTEM_MARKER');
  });

  it('sends native image blocks only when the connected agent advertises image input', async () => {
    const data = Buffer.from('tiny-png').toString('base64');
    const { outcome } = await turn(
      { FAKE_ACP_IMAGE: '1' },
      {
        buildPrompt: (initialize) => {
          expect(initialize.agentCapabilities?.promptCapabilities?.image).toBe(true);
          return [
            { type: 'text', text: 'User: inspect this image' },
            { type: 'image', mimeType: 'image/png', data },
          ];
        },
      },
    );
    expect(outcome).toBe('terminal');
    const state = readState();
    expect(state.prompt).toContainEqual({ type: 'image', mimeType: 'image/png', data });
  });

  it('serializes replay images as native blocks without invoking the file fallback renderer', () => {
    const data = Buffer.from('tiny-png').toString('base64');
    const rendered: unknown[] = [];
    const blocks = buildDevinAcpPromptBlocks({
      nativeImages: true,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is in this screenshot?' },
            { type: 'image', imageData: data, imageMimeType: 'image/png' },
          ],
        },
      ],
      renderContent: (content) => {
        rendered.push(content);
        return Array.isArray(content)
          ? content
              .filter((block) => block.type === 'text')
              .map((block) => block.text)
              .join('\n')
          : content;
      },
    });
    expect(blocks).toEqual([
      { type: 'text', text: 'User: what is in this screenshot?\n\n' },
      { type: 'image', mimeType: 'image/png', data },
    ]);
    expect(JSON.stringify(rendered)).not.toContain('Image attachment');
    expect(JSON.stringify(rendered)).not.toContain(data);
  });

  it('keeps image input on the text/file fallback path when image capability is absent', () => {
    const data = Buffer.from('tiny-png').toString('base64');
    const blocks = buildDevinAcpPromptBlocks({
      nativeImages: false,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'inspect' },
            { type: 'image', imageData: data, imageMimeType: 'image/png' },
          ],
        },
      ],
      renderContent: () => 'inspect\n[Image attachment: /private/image.png]',
    });
    expect(blocks).toEqual([
      { type: 'text', text: 'User: inspect\n[Image attachment: /private/image.png]\n\n' },
    ]);
  });

  it('user cancellation during preflight closes the agent without print fallback', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = turn({ FAKE_ACP_MODE: 'hang-init' }, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 60));
    controller.abort();
    const { events, outcome } = await pending;
    expect(outcome).toBe('terminal');
    expect(events).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('user cancellation closes a wedged prompt without surfacing a provider error', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = turn(
      { FAKE_ACP_MODE: 'hang-prompt' },
      { signal: controller.signal, cancelDisconnectMs: 25 },
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    controller.abort();
    const { events, outcome } = await pending;
    expect(outcome).toBe('terminal');
    expect(events.filter((event) => event.type === 'error')).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('returns fallback without events when the process exits before session negotiation', async () => {
    const { events, outcome } = await turn({ FAKE_ACP_MODE: 'exit-init' });
    expect(outcome).toBe('fallback');
    expect(events).toEqual([]);
  });

  it('returns fallback without events for an unsupported protocol version', async () => {
    const { events, outcome } = await turn({ FAKE_ACP_PROTOCOL: '2' });
    expect(outcome).toBe('fallback');
    expect(events).toEqual([]);
  });

  it('composes Devin instructions without dropping the caller system prompt', () => {
    const instructions = buildDevinAcpInstructions('SYSTEM_MARKER');
    expect(instructions).toContain('SYSTEM_MARKER');
    expect(instructions).toContain('Koryphaios owns tool execution');
    expect(instructions).toContain('mcp_call_tool');
  });
});
