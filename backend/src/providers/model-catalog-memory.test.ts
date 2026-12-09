import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelDef } from '@koryphaios/shared';
import { ModelCatalogMemory } from './model-catalog-memory';

const model = (id: string) => ({ id, name: id }) as unknown as ModelDef;

test('an empty read keeps the last reported list, across launches too', () => {
  const root = mkdtempSync(join(tmpdir(), 'model-memory-'));
  try {
    const path = join(root, 'cache.json');
    const first = new ModelCatalogMemory(path);
    expect(first.resolve('devin', [])).toEqual([]);
    first.resolve('devin', [model('swe')]);
    expect(first.resolve('devin', [])).toEqual([model('swe')]);
    const relaunched = new ModelCatalogMemory(path);
    expect(relaunched.resolve('devin', [])).toEqual([model('swe')]);
    // A fresh answer replaces what was remembered.
    expect(relaunched.resolve('devin', [model('newer')])).toEqual([model('newer')]);
    expect(relaunched.resolve('devin', [])).toEqual([model('newer')]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
