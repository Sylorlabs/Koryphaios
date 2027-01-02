import { describe, expect, it } from 'bun:test';
import { AntigravityProvider } from '../antigravity';
import { ClaudeCodeProvider } from '../claude-code';
import { CodeBuddyProvider } from '../codebuddy';
import { OpenCodeCliProvider } from '../opencode-cli';

describe('CLI model pinning', () => {
  it('requires a qualified OpenCode id when two upstreams list the same model', () => {
    const adapter = Object.create(OpenCodeCliProvider.prototype);
    adapter.listModels = () => [
      { id: 'first/model' },
      { id: 'second/model' },
      { id: 'second/unique' },
    ];
    expect(adapter.resolveCatalogModelId('second/model')).toBe('second/model');
    expect(adapter.resolveCatalogModelId('unique')).toBe('second/unique');
    expect(() => adapter.resolveCatalogModelId('model')).toThrow('multiple providers');
  });

  for (const Adapter of [AntigravityProvider, ClaudeCodeProvider, CodeBuddyProvider]) {
    it(`${Adapter.name} refuses an unknown selection even with another model available`, () => {
      const adapter = Object.create(Adapter.prototype);
      adapter.listModels = () => [{ id: 'listed-model', apiModelId: 'listed-api-id' }];
      expect(adapter.resolveCliModel('listed-model')).toBe('listed-api-id');
      expect(adapter.resolveCliModel('listed-api-id')).toBe('listed-api-id');
      expect(adapter.resolveCliModel('retired-model')).toBeUndefined();
    });
  }
});
