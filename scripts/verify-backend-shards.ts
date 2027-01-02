#!/usr/bin/env bun
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readCiBackendShardContext } from './test-backend-isolated';
import { verifyBackendShardReceipts } from './test-backend-shards';

const MAX_RECEIPT_BYTES = 1024 * 1024;

export function verifyBackendShardArtifacts(
  context: ReturnType<typeof readCiBackendShardContext>,
  shardCount: number,
): ReturnType<typeof verifyBackendShardReceipts> {
  if (
    !['windows', 'macos', 'linux'].includes(context.platform) ||
    !/^[1-9]\d*$/u.test(context.runAttempt) ||
    !Number.isSafeInteger(shardCount) ||
    shardCount < 1 ||
    shardCount > context.inventory.length
  ) {
    throw new Error('Invalid backend shard coverage request');
  }
  const root = join(context.runnerTemp, 'kory-backend-shard-receipts');
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Invalid backend shard receipt directory');
  }
  const expected = Array.from(
    { length: shardCount },
    (_, index) => `${context.platform}-backend-shard-${context.runAttempt}-${index}`,
  );
  const actual = readdirSync(root).sort();
  const expectedNames = [...expected].sort();
  if (
    actual.length !== expectedNames.length ||
    actual.some((name, i) => name !== expectedNames[i])
  ) {
    throw new Error('Missing or extra backend shard artifacts');
  }
  const receipts = expected.map((name, index) => {
    const directory = join(root, name);
    const directoryStat = lstatSync(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error('Invalid backend shard artifact directory');
    }
    const fileName = `backend-shard-${index}.json`;
    const entries = readdirSync(directory);
    if (entries.length !== 1 || entries[0] !== fileName) {
      throw new Error('Missing or extra backend shard receipt file');
    }
    const path = join(directory, fileName);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > MAX_RECEIPT_BYTES) {
      throw new Error('Invalid backend shard receipt file');
    }
    const receipt: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (
      typeof receipt !== 'object' ||
      receipt === null ||
      !('shardIndex' in receipt) ||
      receipt.shardIndex !== index
    ) {
      throw new Error('Backend shard receipt does not match its artifact name');
    }
    return receipt;
  });
  return verifyBackendShardReceipts(
    context.inventory,
    context.headSHA,
    context.runId,
    context.runAttempt,
    context.platform,
    shardCount,
    receipts,
  );
}

function main(): void {
  const args = process.argv.slice(2);
  const shardCount = args.length === 1 && /^\d+$/u.test(args[0]!) ? Number(args[0]) : 0;
  const context = readCiBackendShardContext();
  const result = verifyBackendShardArtifacts(context, shardCount);
  const label = { windows: 'Windows', macos: 'macOS', linux: 'Linux' }[context.platform];
  console.log(
    `Verified all ${result.files} ${label} backend test files across ${shardCount} successful shards (${result.inventorySHA256}).`,
  );
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
