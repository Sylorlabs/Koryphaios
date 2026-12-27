import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { credentialLinkCandidates, mcpConfigCandidates } from '../cli-config-paths';

describe('unverified CLI config roots', () => {
  test('covers both the config root and the nested dot-directory', () => {
    expect(mcpConfigCandidates(join('home'), '.cursor')).toEqual([
      join('home', 'mcp.json'),
      join('home', '.cursor', 'mcp.json'),
    ]);
  });

  test('never emits a duplicate candidate', () => {
    const candidates = mcpConfigCandidates(join('home'), '.grok');
    expect(new Set(candidates).size).toBe(candidates.length);
  });

  test('links each credential at both resolution points', () => {
    const realDir = join('real', '.grok');
    const home = join('home');
    const links = credentialLinkCandidates(realDir, home, '.grok', [
      'auth.json',
      'models_cache.json',
    ]);
    expect(links).toEqual([
      { source: join(realDir, 'auth.json'), target: join(home, 'auth.json') },
      { source: join(realDir, 'auth.json'), target: join(home, '.grok', 'auth.json') },
      { source: join(realDir, 'models_cache.json'), target: join(home, 'models_cache.json') },
      {
        source: join(realDir, 'models_cache.json'),
        target: join(home, '.grok', 'models_cache.json'),
      },
    ]);
  });

  test('keeps every source inside the real config dir', () => {
    // A malformed join here would silently link something outside the CLI's own
    // config, e.g. resolving an absolute target against the source directory.
    const realDir = join('real', '.grok');
    const home = join('home');
    for (const { source } of credentialLinkCandidates(realDir, home, '.grok', ['auth.json'])) {
      expect(source).toBe(join(realDir, 'auth.json'));
      expect(source.startsWith(home)).toBe(false);
    }
  });
});
