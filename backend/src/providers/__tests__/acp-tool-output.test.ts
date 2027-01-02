import { expect, test } from 'bun:test';
import { acpToolOutput } from '../acp/tool-output';

test('a successful exit alone adds nothing to stdout but remains usable as the only evidence', () => {
  const content = [{ type: 'content', content: { type: 'text', text: 'done' } }];
  expect(acpToolOutput(content, { exitCode: 0 })).toBe('done');
  expect(acpToolOutput(undefined, { exitCode: 0 })).toBe('{"exitCode":0}');
  expect(acpToolOutput(content, { exit: 1 })).toContain('{"exit":1}');
  const record = { exitCode: 0, output: 'x'.repeat(40_000) + 'end' };
  expect(acpToolOutput(content, record)).toContain(JSON.stringify(record));
});
