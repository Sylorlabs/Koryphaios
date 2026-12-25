import { describe, expect, test } from 'bun:test';
import { findModelByTolerantId, modelIdBareSignature, modelIdSignature } from './model-id-matching';

describe('modelIdSignature', () => {
  test('drops :free route qualifiers', () => {
    expect(modelIdSignature('deepseek/deepseek-chat:free')).toBe('chat|deepseek');
    expect(modelIdSignature('deepseek/deepseek-chat')).toBe('chat|deepseek');
  });

  test('drops a trailing -free suffix', () => {
    expect(modelIdSignature('openai/gpt-5-free')).toBe(modelIdSignature('openai/gpt-5'));
  });

  test('treats dot/dash/underscore separators as equivalent', () => {
    expect(modelIdSignature('gpt.5')).toBe(modelIdSignature('gpt-5'));
    expect(modelIdSignature('gpt_5')).toBe(modelIdSignature('gpt-5'));
  });

  test('is order-independent', () => {
    expect(modelIdSignature('claude-sonnet-4-6')).toBe(modelIdSignature('sonnet-claude-4-6'));
  });
});

describe('modelIdBareSignature', () => {
  test('strips a provider namespace anywhere in the id', () => {
    expect(modelIdBareSignature('openai/gpt-5', ['openai'])).toBe('5|gpt');
    expect(modelIdBareSignature('x/openai/gpt-5', ['openai'])).toBe('5|gpt|x');
    expect(modelIdBareSignature('gpt-5/openai', ['openai'])).toBe('5|gpt');
  });
});

describe('findModelByTolerantId', () => {
  const catalog = [
    { id: 'openai/gpt-5', name: 'GPT-5' },
    { id: 'anthropic/claude-sonnet-4.6', name: 'Claude Sonnet 4.6' },
    { id: 'deepseek/deepseek-chat-v3', name: 'DeepSeek Chat V3' },
  ];

  test('exact and alias matches win first', () => {
    expect(findModelByTolerantId(catalog, 'openai/gpt-5')?.id).toBe('openai/gpt-5');
  });

  test('resolves a :free variant', () => {
    expect(findModelByTolerantId(catalog, 'deepseek/deepseek-chat-v3:free')?.id).toBe(
      'deepseek/deepseek-chat-v3',
    );
  });

  test('resolves with the provider name inside the id', () => {
    expect(findModelByTolerantId(catalog, 'openai/gpt-5', ['openai'])?.id).toBe('openai/gpt-5');
    expect(findModelByTolerantId(catalog, 'gpt-5/openai', ['openai'])?.id).toBe('openai/gpt-5');
  });

  test('resolves dot/dash variants', () => {
    expect(findModelByTolerantId(catalog, 'claude-sonnet-4.6')?.id).toBe(
      'anthropic/claude-sonnet-4.6',
    );
  });

  test('returns undefined when nothing matches', () => {
    expect(findModelByTolerantId(catalog, 'gpt-99')).toBeUndefined();
  });

  test('does not guess when the tolerant match is ambiguous', () => {
    const dupes = [
      { id: 'a/gpt-5' },
      { id: 'b/gpt-5' },
    ];
    expect(findModelByTolerantId(dupes, 'gpt-5', ['a', 'b'])).toBeUndefined();
  });
});
