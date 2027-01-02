import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildAntigravityHooks } from '../antigravity-permissions';
import { koryBackendUrl } from '../kory-backend-url';

describe('the backend address handed to CLI children', () => {
  it('uses the bound port when only KORYPHAIOS_PORT is set, as in the installed app', () => {
    expect(koryBackendUrl({ KORYPHAIOS_PORT: '27631' })).toBe('http://127.0.0.1:27631');
  });

  it('prefers an explicit URL and never hands out a wildcard host', () => {
    expect(koryBackendUrl({ KORY_BACKEND_URL: 'http://x:1', KORYPHAIOS_PORT: '2' })).toBe(
      'http://x:1',
    );
    expect(koryBackendUrl({ KORYPHAIOS_HOST: '0.0.0.0' })).toBe('http://127.0.0.1:3001');
  });

  it('reaches the Antigravity permission hook command', () => {
    const hooks = buildAntigravityHooks({
      hookScript: '--kory-hook-bridge',
      authFile: '/tmp/grant.json',
      backendUrl: koryBackendUrl({ KORYPHAIOS_PORT: '27631' }),
    });
    expect(hooks).toContain('--backend-url \\"http://127.0.0.1:27631\\"');
  });

  it('is the only way providers read the backend URL', () => {
    const root = join(import.meta.dir, '..');
    // The two bridge processes read the variable their parent set for them.
    const childSide = new Set(['kory-backend-url.ts', 'kory-hook-bridge.ts', 'kory-mcp-bridge.ts']);
    const offenders = readdirSync(root)
      .filter((name) => name.endsWith('.ts') && !childSide.has(name))
      .filter((name) => /process\.env\.KORY_BACKEND_URL/.test(readFileSync(join(root, name), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
