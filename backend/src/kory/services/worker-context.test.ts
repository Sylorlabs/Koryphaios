import { test, expect } from 'bun:test';
import type { ProviderMessage } from '../../providers/types';
import { projectionMessagesTokenUpperBound } from '../../cache/context-window-projection';
import { projectWorkerContext } from './worker-context';

const input = {
  sessionId: 'chat-A',
  agentId: 'worker-A',
  window: 8192,
  model: 'provider:active-model',
  maxTokens: 4096,
  overheadTokens: 1200,
};
const history: ProviderMessage[] = Array.from({ length: 48 }, (_, i) => ({
  role: i % 2 ? 'assistant' : 'user',
  content: 'Context ' + i + '  ' + 'data'.repeat(400),
}));

test('worker projections honor the smaller window, preserve tool pairs and leave the thread unchanged', () => {
  const latest: ProviderMessage[] = [
    { role: 'user', content: 'Remember my correction' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ name: 'read_file', input: { path: 'path' }, id: 'read' }],
    },
    { role: 'tool', tool_call_id: 'read', content: 'Result of read' },
  ];
  const messages = [...history, ...latest];
  const saved = structuredClone(messages);
  const result = projectWorkerContext({ ...input, messages });
  expect(result.maxTokens).toBeLessThanOrEqual(input.maxTokens);
  expect(result.messages[0]?.content).toMatch(/^\[KORY_CONTEXT_PROJECTION/);
  expect(result.messages.slice(-3)).toEqual(latest);
  expect(messages).toEqual(saved);
  expect(
    projectionMessagesTokenUpperBound(result.messages) + result.maxTokens + input.overheadTokens,
  ).toBeLessThanOrEqual(input.window);
  const second = projectWorkerContext({ ...input, messages, agentId: 'worker-B' });
  expect(second.messages[0]?.content).toContain('Earlier worker messages');
});
test('no verified budget leaves canonical history and output settings unchanged', () => {
  expect(projectWorkerContext({ ...input, messages: history, window: undefined })).toEqual({
    messages: history,
    maxTokens: 4096,
  });
});
test('one oversized latest request is never silently dropped', () => {
  const messages: ProviderMessage[] = [
    ...history,
    { role: 'user', content: 'oversized'.repeat(5000) },
  ];
  expect(() => projectWorkerContext({ ...input, messages })).toThrow('latest worker input');
});
