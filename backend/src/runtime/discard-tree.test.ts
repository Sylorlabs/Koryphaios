import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discardTree, settleDiscardedTrees } from './discard-tree';

describe('discardTree', () => {
  test('the path is gone on return and the tree is deleted afterwards', async () => {
    const root = mkdtempSync(join(tmpdir(), 'discard-'));
    const victim = join(root, 'victim');
    mkdirSync(join(victim, 'nested'), { recursive: true });
    writeFileSync(join(victim, 'nested', 'file'), 'x');

    discardTree(victim);
    expect(existsSync(victim)).toBe(false);
    await settleDiscardedTrees();
    expect(readdirSync(root)).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  test('a missing path is a no-op', async () => {
    expect(() => discardTree(join(tmpdir(), 'discard-does-not-exist'))).not.toThrow();
    await settleDiscardedTrees();
  });
});
