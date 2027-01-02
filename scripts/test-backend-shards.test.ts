import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalBackendTestInventory,
  checkBackendTestDiscovery,
  planBackendTestShard,
  parseBackendShardArgument,
  verifyBackendShardReceipts,
  type BackendShardReceipt,
  type BackendShardPlatform,
} from './test-backend-shards';
import { verifyBackendShardArtifacts } from './verify-backend-shards';

const paths = [
  'backend/src/z.test.ts',
  'backend/test/a.test.ts',
  'backend/src/nested/c.test.ts',
  'backend/__tests__/b.test.ts',
  'backend/src/a.test.ts',
];
const headSHA = 'a'.repeat(40);
const runId = '12345';
const runAttempt = '2';

function receipts(count = 3, platform: BackendShardPlatform = 'windows'): BackendShardReceipt[] {
  return Array.from({ length: count }, (_, shardIndex) => {
    const plan = planBackendTestShard(paths, shardIndex, count);
    return {
      schema: 1,
      headSHA,
      runId,
      runAttempt,
      platform,
      shardIndex,
      shardCount: count,
      inventorySHA256: plan.inventorySHA256,
      results: plan.files.map((path) => ({ path, status: 0 })),
    };
  });
}

describe('complete backend shard coverage', () => {
  test('shards cannot silently carry focused, coverage, or single-process filters', () => {
    expect(parseBackendShardArgument(['--shard=0/4'])).toEqual({
      shardIndex: 0,
      shardCount: 4,
    });
    expect(parseBackendShardArgument(['--file=backend/src/a.test.ts'])).toBeUndefined();
    for (const args of [
      ['--shard=0/4', '--file=backend/src/a.test.ts'],
      ['--shard=0/4', '--test-name-pattern', 'sample'],
      ['--shard=0/4', '--single-process'],
      ['--shard=0/4', '--coverage'],
      ['--shard=4/4'],
      ['--shard=0/0'],
      ['--shard'],
    ]) {
      expect(() => parseBackendShardArgument(args)).toThrow();
    }
  });

  test('stable, exact disjoint union and balanced file counts', () => {
    const actual = [0, 1, 2].map((index) => planBackendTestShard(paths, index, 3));
    expect(actual.map((part) => part.files.length)).toEqual([2, 2, 1]);
    expect(actual.flatMap((part) => part.files).sort()).toEqual([...paths].sort());
    expect(new Set(actual.flatMap((part) => part.files)).size).toBe(paths.length);
    expect(actual[0]).toEqual(planBackendTestShard([...paths].reverse(), 0, 3));
    expect(new Set(actual.map((part) => part.inventorySHA256)).size).toBe(1);
    expect(checkBackendTestDiscovery(paths, [...paths].reverse())).toEqual([...paths].sort());
  });

  test('refuses incomplete or aliased inventory and malformed shard coordinates', () => {
    expect(() => checkBackendTestDiscovery(paths.slice(1), paths)).toThrow('inventories differ');
    expect(() =>
      checkBackendTestDiscovery([...paths, 'backend/src/generated.test.ts'], paths),
    ).toThrow('inventories differ');
    for (const path of [
      paths[0]!,
      'backend/src/Z.test.ts',
      'backend/src/../bad.test.ts',
      'backend\\src\\bad.test.ts',
      './backend/src/bad.test.ts',
      'frontend/src/bad.test.ts',
    ]) {
      expect(() => canonicalBackendTestInventory([...paths, path])).toThrow();
    }
    expect(() => planBackendTestShard(paths, 3, 3)).toThrow('coordinates');
    expect(() => planBackendTestShard(paths, 0, 0)).toThrow('coordinates');
    expect(() => planBackendTestShard(paths, 0, 6)).toThrow('coordinates');
    expect(() => planBackendTestShard([], 0, 1)).toThrow('empty inventory');
  });

  test('only a full same-commit, same-platform successful union passes', () => {
    const good = receipts();
    expect(
      verifyBackendShardReceipts(
        paths,
        headSHA,
        runId,
        runAttempt,
        'windows',
        3,
        [...good].reverse(),
      ),
    ).toEqual({
      files: paths.length,
      inventorySHA256: good[0]!.inventorySHA256,
    });
    const first = good[0]!;
    const check = (replacement: unknown) =>
      verifyBackendShardReceipts(paths, headSHA, runId, runAttempt, 'windows', 3, [
        replacement,
        ...good.slice(1),
      ]);
    for (const invalid of [
      { ...first, headSHA: 'b'.repeat(40) },
      { ...first, runId: '54321' },
      { ...first, runAttempt: '1' },
      { ...first, platform: 'macos' },
      { ...first, shardCount: 4 },
      { ...first, shardIndex: 1 },
      { ...first, inventorySHA256: '0'.repeat(64) },
      { ...first, results: first.results.slice(1) },
      { ...first, results: new Array(first.results.length) },
      { ...first, results: [null, ...first.results.slice(1)] },
      { ...first, results: [first.results[0], first.results[0]] },
      { ...first, results: [...first.results].reverse() },
      {
        ...first,
        results: [{ ...first.results[0], status: 1 }, ...first.results.slice(1)],
      },
      { ...first, results: [{ ...first.results[0], status: '0' }, ...first.results.slice(1)] },
    ]) {
      expect(() => check(invalid)).toThrow();
    }
    expect(() =>
      verifyBackendShardReceipts(paths, headSHA, runId, runAttempt, 'windows', 3, good.slice(1)),
    ).toThrow();
    expect(() =>
      verifyBackendShardReceipts(paths, headSHA, runId, runAttempt, 'windows', 3, [...good, first]),
    ).toThrow();
  });

  test('accepts only actual-platform artifact names and complete receipts for all three platforms', () => {
    for (const platform of ['windows', 'macos', 'linux'] as const) {
      const runnerTemp = mkdtempSync(join(tmpdir(), 'backend-shard-artifacts-'));
      try {
        const context = { headSHA, runId, runAttempt, platform, inventory: paths, runnerTemp };
        const root = join(runnerTemp, 'kory-backend-shard-receipts');
        mkdirSync(root);
        const good = receipts(3, platform);
        const write = (receipt: BackendShardReceipt) => {
          const directory = join(
            root,
            `${platform}-backend-shard-${runAttempt}-${receipt.shardIndex}`,
          );
          mkdirSync(directory, { recursive: true });
          writeFileSync(
            join(directory, `backend-shard-${receipt.shardIndex}.json`),
            JSON.stringify(receipt),
          );
        };
        for (const receipt of good) write(receipt);
        const expected = { files: paths.length, inventorySHA256: good[0]!.inventorySHA256 };
        expect(verifyBackendShardArtifacts(context, 3)).toEqual(expected);
        expect(() => verifyBackendShardArtifacts({ ...context, runAttempt: 'invalid' }, 3)).toThrow(
          'Invalid backend shard coverage request',
        );

        const otherPlatform = platform === 'windows' ? 'macos' : 'windows';
        write({ ...good[0]!, platform: otherPlatform });
        expect(() => verifyBackendShardArtifacts(context, 3)).toThrow('receipt identity');
        write(good[0]!);
        const foreignName = join(root, `${otherPlatform}-backend-shard-${runAttempt}-0`);
        mkdirSync(foreignName);
        expect(() => verifyBackendShardArtifacts(context, 3)).toThrow('Missing or extra');
        rmSync(foreignName, { recursive: true });
        expect(verifyBackendShardArtifacts(context, 3)).toEqual(expected);

        const staleName = join(root, `${platform}-backend-shard-1-0`);
        mkdirSync(staleName);
        expect(() => verifyBackendShardArtifacts(context, 3)).toThrow('Missing or extra');
        rmSync(staleName, { recursive: true });
        const receiptDirectory = join(root, `${platform}-backend-shard-${runAttempt}-0`);
        rmSync(receiptDirectory, { recursive: true });
        expect(() => verifyBackendShardArtifacts(context, 3)).toThrow('Missing or extra');
      } finally {
        rmSync(runnerTemp, { recursive: true, force: true });
      }
    }
  });
});
