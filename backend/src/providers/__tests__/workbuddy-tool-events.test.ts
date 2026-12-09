import { describe, expect, test } from 'bun:test';
import { workBuddyToolTracker } from '../workbuddy-tool-events';
import { recordedToolIdentity } from '../recorded-tool';

const meta = (name: string) => ({ _meta: { 'codebuddy.ai/toolName': name } });

describe('WorkBuddy tool reports', () => {
  test('reports one call under its real name and arguments', () => {
    const track = workBuddyToolTracker();
    const events = [
      ...track(
        { sessionUpdate: 'tool_call', toolCallId: '1', title: 'Read /a.ts', ...meta('Read') },
        '',
      ),
      ...track(
        { sessionUpdate: 'tool_call_update', toolCallId: '1', rawInput: { file_path: '/a.ts' } },
        '',
      ),
      ...track({ sessionUpdate: 'tool_call_update', toolCallId: '1', status: 'completed' }, 'body'),
    ];
    expect(events).toEqual([
      { type: 'thinking_stop' },
      {
        type: 'tool_executed',
        toolCallId: '1',
        toolName: 'Read',
        toolInput: '{"file_path":"/a.ts"}',
        toolOutput: 'body',
        isError: false,
      },
    ]);
  });

  test.each([
    ['mcp__kory__kory__write_file', 'mcp__kory__kory__write_file'],
    ['mcp__playwright__browser_navigate', 'mcp__playwright__browser_navigate'],
  ])('unwraps DeferExecuteTool to %s', (destination, expected) => {
    const track = workBuddyToolTracker();
    track(
      {
        sessionUpdate: 'tool_call',
        toolCallId: '1',
        rawInput: { toolName: destination, params: { path: 'a' } },
        ...meta('DeferExecuteTool'),
      },
      '',
    );
    expect(
      track({ sessionUpdate: 'tool_call_update', toolCallId: '1', status: 'failed' }, 'no'),
    ).toMatchObject([{ toolName: expected, toolInput: '{"path":"a"}', isError: true }]);
  });

  test('leaves an ordinary tool with a `params` argument alone', () => {
    expect(recordedToolIdentity('Read', { toolName: 'x', params: {} })).toEqual({
      name: 'Read',
      input: { toolName: 'x', params: {} },
    });
  });
});
