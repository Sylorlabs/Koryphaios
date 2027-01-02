import { describe, expect, it } from 'bun:test';
import { SuggestNextStepTool } from '../interaction';
import type { ToolContext } from '../registry';

const tool = new SuggestNextStepTool();
const run = (input: Record<string, unknown>, callerRole = 'manager') =>
  tool.run({ callerRole, sessionId: 's' } as unknown as ToolContext, {
    id: 'c',
    name: tool.name,
    input,
  });

describe('suggest_next_step', () => {
  it('returns at once, with no user-input channel to wait on', async () => {
    const result = await run({ question: 'Apply the fix?', options: ['Yes', 'No'] });
    expect(result.isError).toBe(false);
    expect(result.output).toContain('under your reply');
  });

  it('explains a malformed call so the model can correct it', async () => {
    const result = await run({ question: 'Apply the fix?', options: [] });
    expect(result.isError).toBe(true);
    expect(result.output).toContain('1-3 button labels');
  });

  it('is refused for workers', async () => {
    expect((await run({ question: 'Q?', options: ['A'] }, 'worker')).isError).toBe(true);
  });
});
