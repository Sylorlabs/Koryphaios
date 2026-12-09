import { expect, test } from 'bun:test';
import { recordedToolIdentity } from '../recorded-tool';

test("Devin's MCP dispatcher is shown as the tool it called", () => {
  expect(
    recordedToolIdentity('mcp_call_tool', {
      server_name: 'kory',
      tool_name: 'kory__delegate_to_worker',
      arguments: { task: 'x' },
    }),
  ).toEqual({ name: 'mcp__kory__kory__delegate_to_worker', input: { task: 'x' } });
});
