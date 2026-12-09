import { describe, expect, it } from 'vitest';
import { isAccountScopedModelId, unresolvedModelLabel } from './unresolved-model-label';

describe('unresolvedModelLabel', () => {
  it('hides an account-scoped CLI model id behind a disconnected label', () => {
    const id = 'codex-account:Y2xpOmNvZGV4OkwxK0FCQw:gpt-5.5';
    expect(isAccountScopedModelId(id)).toBe(true);
    expect(unresolvedModelLabel('Codex', id)).toBe('Codex (disconnected)');
    expect(unresolvedModelLabel(null, id)).toBe('Disconnected');
  });

  it('keeps an ordinary unresolved model name', () => {
    expect(unresolvedModelLabel('OpenAI', 'gpt-4o')).toBe('gpt-4o');
  });
});
