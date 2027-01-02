import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initTools } from '../../bootstrap';
import { readModelCapability } from '../../providers/model-capability-catalog';
import { setContext } from '../../context';
import { DEFAULT_AGENT_SETTINGS } from '../../agent-settings';
import { getVideoHistoryEntry } from '../../images/video-history';
import { listImageHistory } from '../../images/image-history';
import { KORY_TOOLS } from '../../providers/kory-mcp-bridge';
import { withProviderExecutionScope } from '../../providers/execution-scope';
import { resolveToolPermissionPolicy, decideToolPermission } from '../permission-policy';
import { toolResultDisplayImages } from '../tool-images';
import type { ToolContext } from '../registry';

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
// A 16x16 silent one-second blue-frame H.264 MP4 produced locally by FFmpeg.
const MP4 =
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMwbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAlt0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAHTbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAQABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABfm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAT5zdGJsAAAAvnN0c2QAAAAAAAAAAQAAAK5hdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABFExhdmM2My4xLjEwMiBsaWJ4MjY0AAAAAAAAAAAAAAAAGP//AAAANGF2Y0MBZAAK/+EAF2dkAAqs2V7ARAAAAwAEAAADABA8SJZYAQAGaOvjyyLA/fj4AAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAABa4AAAAAAAAABhzdHRzAAAAAAAAAAEAAAACAAAgAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAACAAAAAQAAABxzdHN6AAAAAAAAAAAAAAACAAACywAAAAwAAAAUc3RjbwAAAAAAAAABAAADYAAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRhAAAAAQAAAABMYXZmNjMuMS4xMDIAAAAIZnJlZQAAAt9tZGF0AAACrQYF//+p3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSByMzIyMiBiMzU2MDVhIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MzoweDExMyBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTEgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0zIGJfcHlyYW1pZD0yIGJfYWRhcHQ9MSBiX2JpYXM9MCBkaXJlY3Q9MSB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTIgc2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2thaGVhZD00MCByYz1jcmYgbWJ0cmVlPTEgY3JmPTIzLjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAAAWZYiEABT//uzafgU3DFb59dMhveABgQAAAAhBmiFsQS/+4A==';
const originalFetch = globalThis.fetch;
const previousDir = process.env.KORYPHAIOS_DATA_DIR;
const root = mkdtempSync(join(tmpdir(), 'kory-media-agent-'));
const providerConfigs = {
  customimage: {
    custom: true,
    kind: 'openai',
    baseUrl: 'http://localhost:9999/v1',
    activeAccountId: 'image-a',
    models: ['chat-image', 'gen'],
  },
  customvideo: {
    custom: true,
    kind: 'openai',
    baseUrl: 'http://localhost:9999/v1',
    models: ['video-only'],
  },
  luma: { baseUrl: 'http://localhost:9998', apiKey: 'synthetic-only', activeAccountId: 'video-a' },
};
let calls: Array<{ url: string; body?: unknown }> = [];
let rejectImage = false;
const policy = resolveToolPermissionPolicy({
  ...DEFAULT_AGENT_SETTINGS,
  permissionMode: 'guarded',
});
const context: ToolContext = {
  sessionId: 'synthetic-media-chat',
  callerRole: 'manager',
  agentId: 'kory-manager',
  workingDirectory: root,
  validateToolInput: true,
  permissionPolicy: policy,
  waitForToolApproval: async () => 'Allow once',
};
beforeAll(() => {
  process.env.KORYPHAIOS_DATA_DIR = root;
  setContext({
    providers: {
      getConfigs: () => providerConfigs,
      get: (id: string) =>
        id === 'customimage'
          ? {
              getModelCapabilityCatalog: () => ({
                state: 'fresh',
                models: [
                  readModelCapability(
                    { input_modalities: ['image'], output_modalities: ['text'] },
                    'chat-image',
                  ),
                  readModelCapability(
                    { output_modalities: ['image'], endpoints: ['/v1/images/generations'] },
                    'gen-api',
                  ),
                ],
              }),
            }
          : id === 'customvideo'
            ? {
                getModelCapabilityCatalog: () => ({
                  state: 'fresh',
                  models: [
                    readModelCapability(
                      { output_modalities: ['video'], endpoints: ['/v1/videos'] },
                      'video-only',
                    ),
                  ],
                }),
              }
            : undefined,
    },
  } as never);
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({
      url,
      body: init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    if (url === 'http://localhost:9999/v1/images/generations') {
      return rejectImage
        ? Response.json({ error: { message: 'synthetic refused' } }, { status: 400 })
        : Response.json({ data: [{ b64_json: PNG }] });
    }
    if (url === 'http://localhost:9998/generations') return Response.json({ id: 'synthetic-clip' });
    if (url === 'http://localhost:9998/generations/synthetic-clip')
      return Response.json({
        state: 'completed',
        assets: { video: 'data:video/mp4;base64,' + MP4 },
      });
    throw new Error('Unexpected synthetic request: ' + url);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
  if (previousDir === undefined) delete process.env.KORYPHAIOS_DATA_DIR;
  else process.env.KORYPHAIOS_DATA_DIR = previousDir;
  rmSync(root, { recursive: true, force: true });
});

test('runtime and managed MCP tool catalogs expose manager-only image/video discovery and generation', async () => {
  const registry = await initTools({} as never);
  for (const name of ['list_media_models', 'generate_image', 'generate_video']) {
    expect(registry.getToolDefsForRole('manager').some((t) => t.name === name)).toBe(true);
    expect(registry.isAllowedForRole(name, 'worker')).toBe(false);
    expect(KORY_TOOLS.find((t) => t.name === 'kory__' + name)?.role).toBe('manager');
  }
  expect(decideToolPermission(policy, 'generate_image').action).toBe('ask');
  expect(decideToolPermission(policy, 'generate_video').action).toBe('ask');
  expect(decideToolPermission(policy, 'list_media_models').action).toBe('allow');
  calls = [];
  const result = await registry.execute(context, {
    id: 'discover',
    name: 'list_media_models',
    input: {},
  });
  expect(result.isError).toBe(false);
  const { providers } = JSON.parse(result.output);
  expect(providers.find((p: any) => p.provider === 'customimage')).toMatchObject({
    accountId: 'image-a',
    models: [{ id: 'gen-api', evidence: 'provider-catalog', entitlement: 'unverified' }],
  });
  expect(providers.find((p: any) => p.provider === 'luma')?.accountId).toBe('video-a');
  expect(providers.find((p: any) => p.provider === 'luma')?.models[0].evidence).toBe(
    'adapter-contract',
  );
  expect(providers.some((p: any) => p.provider === 'customvideo')).toBe(false);
  expect(result.output).not.toContain('synthetic-only');
  expect(calls).toHaveLength(0);
});

test('actual ToolRegistry blocks denied approval and wrong account before dispatch, then attaches only a valid successful image', async () => {
  const registry = await initTools({} as never);
  const input = {
    prompt: 'solid blue fixture',
    provider: 'customimage',
    model: 'gen-api',
    accountId: 'image-a',
  };
  calls = [];
  const denied = await registry.execute(
    { ...context, waitForToolApproval: async () => 'Reject' },
    { id: 'denied', name: 'generate_image', input },
  );
  expect(denied.isError).toBe(true);
  const wrong = await registry.execute(
    { ...context, activeProvider: 'customimage', activeAccountId: 'other-account' },
    { id: 'wrong', name: 'generate_image', input },
  );
  expect(wrong.isError).toBe(true);
  expect(wrong.output).toContain('No account was switched');
  expect(calls).toHaveLength(0);
  const generated = await registry.execute(context, { id: 'image', name: 'generate_image', input });
  expect(generated.isError).toBe(false);
  expect(toolResultDisplayImages(generated)).toEqual([{ mimeType: 'image/png', data: PNG }]);
  expect(calls[0]).toMatchObject({
    url: 'http://localhost:9999/v1/images/generations',
    body: { model: 'gen-api' },
  });
  expect(await listImageHistory(20)).toHaveLength(0);
  rejectImage = true;
  const failed = await registry.execute(context, { id: 'failed', name: 'generate_image', input });
  rejectImage = false;
  expect(failed.isError).toBe(true);
  expect(toolResultDisplayImages(failed)).toEqual([]);
});

test('actual video tool returns persisted clip bytes, and no local media leaks into device-scoped tool discovery', async () => {
  const registry = await initTools({} as never);
  const scope = { sessionId: context.sessionId, providers: new Map(), assertActive: () => {} };
  calls = [];
  const remote = await withProviderExecutionScope(scope, () =>
    registry.execute(context, { id: 'remote', name: 'list_media_models', input: {} }),
  );
  expect(remote.isError).toBe(true);
  expect(calls).toHaveLength(0);
  const result = await registry.execute(context, {
    id: 'clip',
    name: 'generate_video',
    input: {
      provider: 'luma',
      model: 'ray-2',
      accountId: 'video-a',
      prompt: 'silent blue frame',
      duration: '5s',
    },
  });
  expect(result.isError).toBe(false);
  const { historyId } = JSON.parse(result.output);
  const saved = await getVideoHistoryEntry(historyId);
  expect(saved?.videoBase64).toBe(MP4);
  expect(saved?.mimeType).toBe('video/mp4');
  expect(calls.map((c) => c.url)).toEqual([
    'http://localhost:9998/generations',
    'http://localhost:9998/generations/synthetic-clip',
  ]);
});
