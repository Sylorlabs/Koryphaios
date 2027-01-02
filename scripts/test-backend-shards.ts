import { createHash } from 'node:crypto';

export type BackendShardPlatform = 'windows' | 'macos' | 'linux';

export interface BackendShardFileResult {
  path: string;
  status: number;
}

export interface BackendShardReceipt {
  schema: 1;
  headSHA: string;
  runId: string;
  runAttempt: string;
  platform: BackendShardPlatform;
  shardIndex: number;
  shardCount: number;
  inventorySHA256: string;
  results: readonly BackendShardFileResult[];
}

export interface BackendShardCoordinates {
  shardIndex: number;
  shardCount: number;
}

/** Sharding is a full-suite CI mode, never a combination with Bun filters. */
export function parseBackendShardArgument(
  args: readonly string[],
): BackendShardCoordinates | undefined {
  if (!args.some((arg) => arg === '--shard' || arg.startsWith('--shard='))) return undefined;
  const match = args.length === 1 ? /^--shard=(\d+)\/(\d+)$/u.exec(args[0]!) : null;
  if (!match) fail('shard mode cannot be combined with other test arguments');
  const shardIndex = Number(match[1]);
  const shardCount = Number(match[2]);
  if (
    !Number.isSafeInteger(shardIndex) ||
    !Number.isSafeInteger(shardCount) ||
    shardIndex < 0 ||
    shardCount < 1 ||
    shardIndex >= shardCount
  ) {
    fail('invalid shard coordinates');
  }
  return { shardIndex, shardCount };
}

function fail(reason: string): never {
  throw new Error(`Backend shard coverage: ${reason}`);
}

/** Accept canonical repository-relative POSIX paths from the actual full discovery,
 * never user-supplied Bun selection filters or a hand-maintained allowlist. */
export function canonicalBackendTestInventory(paths: readonly string[]): string[] {
  if (!Array.isArray(paths) || paths.length === 0) fail('empty inventory');
  const seen = new Set<string>();
  for (const path of paths) {
    if (
      typeof path !== 'string' ||
      !/^backend\/(?:__tests__|src|test)\/.+\.test\.ts$/u.test(path) ||
      /[\\\x00-\x1f\x7f]/u.test(path) ||
      path !== path.trim() ||
      path.split('/').some((segment) => !segment || segment === '.' || segment === '..')
    ) {
      fail('invalid test path');
    }
    // Case-insensitive and normalized filesystem aliases must not count twice.
    const key = path.normalize('NFC').toLowerCase();
    if (seen.has(key)) fail('duplicate or aliased test path');
    seen.add(key);
  }
  return [...paths].sort();
}

export function checkBackendTestDiscovery(
  discoveredPaths: readonly string[],
  trackedPaths: readonly string[],
): string[] {
  const discovered = canonicalBackendTestInventory(discoveredPaths);
  const tracked = canonicalBackendTestInventory(trackedPaths);
  if (
    discovered.length !== tracked.length ||
    discovered.some((path, index) => path !== tracked[index])
  ) {
    fail('auto-discovered and tracked inventories differ');
  }
  return discovered;
}

function digest(inventory: readonly string[]): string {
  return createHash('sha256')
    .update(inventory.join('\n') + '\n')
    .digest('hex');
}

function validateShardCoordinates(
  shardIndex: number,
  shardCount: number,
  inventoryLength: number,
): void {
  if (
    !Number.isSafeInteger(shardIndex) ||
    !Number.isSafeInteger(shardCount) ||
    shardCount < 1 ||
    shardCount > inventoryLength ||
    shardIndex < 0 ||
    shardIndex >= shardCount
  ) {
    fail('invalid shard coordinates');
  }
}

/** Zero-based modulo over one canonical ordered inventory. */
export function planBackendTestShard(
  paths: readonly string[],
  shardIndex: number,
  shardCount: number,
): { inventorySHA256: string; files: string[] } {
  const inventory = canonicalBackendTestInventory(paths);
  validateShardCoordinates(shardIndex, shardCount, inventory.length);
  return {
    inventorySHA256: digest(inventory),
    files: inventory.filter((_, index) => index % shardCount === shardIndex),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Fail closed on missing, duplicate, stale, incomplete or failed shard receipts.
 * The runner must emit result rows only from actual completed child results. */
export function verifyBackendShardReceipts(
  paths: readonly string[],
  headSHA: string,
  runId: string,
  runAttempt: string,
  platform: BackendShardPlatform,
  shardCount: number,
  receipts: readonly unknown[],
): { files: number; inventorySHA256: string } {
  const inventory = canonicalBackendTestInventory(paths);
  validateShardCoordinates(0, shardCount, inventory.length);
  if (!/^[0-9a-f]{40}$/u.test(headSHA)) fail('invalid expected commit');
  if (!/^[1-9]\d*$/u.test(runId) || !/^[1-9]\d*$/u.test(runAttempt)) {
    fail('invalid expected CI run identity');
  }
  if (!['windows', 'macos', 'linux'].includes(platform)) fail('invalid expected platform');
  if (!Array.isArray(receipts) || receipts.length !== shardCount) fail('missing or extra receipt');

  const inventorySHA256 = digest(inventory);
  const seen = new Set<number>();
  for (const receipt of receipts) {
    if (
      !isRecord(receipt) ||
      receipt.schema !== 1 ||
      receipt.headSHA !== headSHA ||
      receipt.runId !== runId ||
      receipt.runAttempt !== runAttempt ||
      receipt.platform !== platform ||
      receipt.shardCount !== shardCount ||
      receipt.inventorySHA256 !== inventorySHA256 ||
      typeof receipt.shardIndex !== 'number' ||
      !Array.isArray(receipt.results)
    ) {
      fail('invalid receipt identity');
    }
    const index = receipt.shardIndex;
    validateShardCoordinates(index, shardCount, inventory.length);
    if (seen.has(index)) fail('duplicate shard receipt');
    seen.add(index);
    const expected = inventory.filter((_, position) => position % shardCount === index);
    const results = receipt.results;
    if (
      results.length !== expected.length ||
      expected.some((path, position) => {
        const row = results[position];
        return !isRecord(row) || row.path !== path || row.status !== 0;
      })
    ) {
      fail('incomplete, out-of-order or failed shard execution');
    }
  }
  if (seen.size !== shardCount) fail('missing shard');
  return { files: inventory.length, inventorySHA256 };
}
