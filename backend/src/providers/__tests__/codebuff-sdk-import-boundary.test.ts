import { expect, mock, test } from 'bun:test';
import type { StreamRequest } from '../types';

// An SDK module factory is lazy in Bun; register before dynamically importing
// provider/catalog modules. A real SDK import must increment this counter.
// The mock never opens any account, network connection or process.
let sdkLoads = 0;
mock.module('@codebuff/sdk', () => {
  sdkLoads++;
  return { CodebuffClient: class {}, getCustomToolDefinition: (definition: unknown) => definition };
});

test('Codebuff metadata and the missing-key guard do not load SDK; legacy export still uses exact names', async () => {
  expect(sdkLoads).toBe(0);
  const { CodebuffProvider, CODEBUFF_BASE_AGENT } = await import('../codebuff');
  // This is the original package-startup regression: merely importing the
  // provider reached the legacy Freebuff module through the store composer.
  expect(sdkLoads).toBe(0);
  const provider = new CodebuffProvider({ name: 'codebuff' });
  expect(provider.isAvailable()).toBe(false);
  expect(provider.listModels().map(model => model.apiModelId)).toEqual([CODEBUFF_BASE_AGENT]);
  expect(provider.getModelDiscoveryError()).toContain(CODEBUFF_BASE_AGENT);
  const events = [];
  for await (const event of provider.streamResponse({ model: CODEBUFF_BASE_AGENT, messages: [] } as StreamRequest))
    events.push(event);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ type: 'error', error: expect.stringContaining('API key is missing') });
  const { extendStoreAgentWithKoryTools } = await import('../codebuff-base-agent');
  const { KORY_CUSTOM_TOOL_NAMES } = await import('../codebuff-custom-tool-names');
  const extended = extendStoreAgentWithKoryTools({ version: 'fixture', template: { toolNames: ['upstream'] } });
  expect(extended.toolNames).toEqual(['upstream', ...KORY_CUSTOM_TOOL_NAMES]);
  expect(KORY_CUSTOM_TOOL_NAMES).toHaveLength(19);
  expect(new Set(KORY_CUSTOM_TOOL_NAMES).size).toBe(19);
  expect(sdkLoads).toBe(0);
  // A positive control verifies the mock detects actual SDK initialization,
  // while the legacy external import preserves the exact canonical tuple.
  const legacy = await import('../freebuff');
  expect(sdkLoads).toBe(1);
  expect(legacy.KORY_CUSTOM_TOOL_NAMES).toBe(KORY_CUSTOM_TOOL_NAMES);
});
