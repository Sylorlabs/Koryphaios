import { describe, it, expect } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('Backend entry points', () => {
  it('should have server entry file', () => {
    expect(existsSync(resolve(import.meta.dir, '../server.ts'))).toBe(true);
  });

  it.each([
    ['server.ts', ['./server/websocket-handler', './routes/v1/messages', './routes/v1/agent-settings']],
    ['bootstrap.ts', ['./ws/ws-manager', './server/plugins']],
  ] as const)('wires the chat transport and its dependencies through %s', (file, required) => {
    const entry = resolve(import.meta.dir, '..', file);
    const transpiler = new Bun.Transpiler({ loader: 'ts' });
    const imports = transpiler.scanImports(readFileSync(entry, 'utf8')).map((item) => item.path);
    for (const path of required) {
      expect(imports).toContain(path);
      expect(existsSync(resolve(import.meta.dir, '..', path + '.ts'))).toBe(true);
    }
  });
});
