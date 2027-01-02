import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nanoid } from 'nanoid';
import { db, initDb, sessions, supervisedProcesses } from '../db';
import { eq } from 'drizzle-orm';
import {
  invalidateManagedRuntimeDataUsageCache,
  managedRuntimeDataUsage,
  pruneManagedRuntimeData,
} from './data-retention';

beforeAll(async () => {
  await initDb();
});
const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();
const old = new Date(now - 40 * DAY);
const roots: string[] = [];
const ids: string[] = [];
const processes: string[] = [];
const cleanup: Promise<unknown>[] = [];

function fixtureRoot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kory-retention-fixture-')));
  roots.push(root);
  return root;
}

function ageTree(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return; // never age the target
  if (stat.isDirectory()) for (const name of readdirSync(path)) ageTree(join(path, name));
  utimesSync(path, old, old);
}
function cli(root: string, id = nanoid(12)) {
  const dir = join(root, 'devin-home', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'AGENTS.md'), 'synthetic rules');
  ageTree(dir);
  return dir;
}
function repo(root: string, complete = false) {
  const dir = join(root, 'chat-repositories', randomUUID());
  mkdirSync(join(dir, 'disabled-hooks'), { recursive: true });
  if (complete) {
    mkdirSync(join(dir, 'checkout'));
    writeFileSync(join(dir, 'checkout', 'synthetic.bin'), Buffer.alloc(1024));
    writeFileSync(
      join(dir, 'owner.json'),
      JSON.stringify({ version: 1, checkout: join(dir, 'checkout'), sourceRoot: root }),
    );
  }
  ageTree(dir);
  return dir;
}
async function session(id: string, metadata?: string, workingDirectory?: string) {
  ids.push(id);
  await db.insert(sessions).values({
    id,
    title: 'Synthetic retention',
    metadata,
    workingDirectory,
    archivedAt: new Date(now),
    createdAt: new Date(now),
    updatedAt: new Date(now),
  });
}

afterEach(async () => {
  await Promise.all(cleanup.splice(0));
  for (const id of processes.splice(0))
    await db.delete(supervisedProcesses).where(eq(supervisedProcesses.id, id));
  for (const id of ids.splice(0)) await db.delete(sessions).where(eq(sessions.id, id));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  invalidateManagedRuntimeDataUsageCache();
});

describe('managed runtime data retention', () => {
  test('only proven stale CLI homes and repository containers are removed; actual archived/session/process refs and unknown Freebuff stay', async () => {
    const root = fixtureRoot();
    const id = nanoid(12);
    const live = cli(root, id);
    const stale = cli(root);
    const fresh = cli(root);
    writeFileSync(join(fresh, 'AGENTS.md'), 'recent nested write');
    const global = join(root, 'devin-home', 'accounts');
    mkdirSync(global);
    writeFileSync(join(global, 'fixture.txt'), 'shared account-state fixture');
    ageTree(global);
    const preservedRepo = repo(root, true);
    const staleRepo = repo(root, true);
    const failedAttempt = repo(root);
    const projectRef = repo(root, true);
    const runningRef = repo(root, true);
    const runningId = nanoid(12);
    const activeCli = cli(root, runningId);
    const run = join(root, 'freebuff-runs', '1234567890123-1234567890abcdef');
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, 'fixture.txt'), 'unknown mount fixture');
    ageTree(run);
    // Actual session ID equals the aged CLI basename. Archived is still recoverable.
    await session(
      id,
      JSON.stringify({
        gitWorkspace: { path: join(preservedRepo, 'checkout'), repositoryPath: '/tmp/source' },
      }),
    );
    await session(nanoid(12), undefined, join(projectRef, 'checkout'));
    const processId = randomUUID();
    processes.push(processId);
    await db.insert(supervisedProcesses).values({
      id: processId,
      name: 'synthetic retained process record',
      command: 'fixture',
      cwd: join(runningRef, 'checkout'),
      pid: 0,
      sessionId: runningId,
      status: 'running',
      createdAt: new Date(now),
      updatedAt: new Date(now),
    });
    const before = await managedRuntimeDataUsage({ dataRoot: root, force: true });
    const result = await pruneManagedRuntimeData({ dataRoot: root, now });
    expect(result).toMatchObject({
      removedSessionCliHomes: 1,
      removedChatRepositories: 2,
      removedRunRoots: 0,
      pendingDirectories: 0,
      failedDirectories: 0,
      skippedUnverifiedRunRoots: 1,
      referencesAvailable: true,
    });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(staleRepo)).toBe(false);
    expect(existsSync(failedAttempt)).toBe(false);
    for (const path of [live, fresh, global, preservedRepo, projectRef, activeCli, runningRef, run])
      expect(existsSync(path)).toBe(true);
    expect((await managedRuntimeDataUsage({ dataRoot: root })).totalBytes).toBeLessThan(
      before.totalBytes,
    );
  });

  test.skipIf(process.platform === 'win32')(
    'never follows redirected roots, child links, or referenced canonical aliases',
    async () => {
      const root = fixtureRoot();
      const outside = fixtureRoot();
      const target = cli(outside);
      const linkName = nanoid(12);
      mkdirSync(join(root, 'devin-home'), { recursive: true });
      symlinkSync(target, join(root, 'devin-home', linkName), 'dir');
      symlinkSync(join(outside, 'devin-home'), join(root, 'chat-repositories'), 'dir');
      const nested = cli(root);
      const nestedLink = join(nested, 'outside-link');
      symlinkSync(target, nestedLink, 'dir');
      lutimesSync(nestedLink, old, old);
      ageTree(nested);
      const guarded = cli(root);
      const alias = join(outside, 'checkout-alias');
      symlinkSync(guarded, alias, 'dir');
      await session(nanoid(12), undefined, alias);
      const result = await pruneManagedRuntimeData({ dataRoot: root, now });
      expect(result.removedSessionCliHomes).toBe(1);
      expect(existsSync(nested)).toBe(false);
      expect(result.removedChatRepositories).toBe(0);
      expect(result.skippedUnverifiedDirectories).toBeGreaterThanOrEqual(2);
      expect(existsSync(join(target, 'AGENTS.md'))).toBe(true);
      expect(lstatSync(join(root, 'devin-home', linkName)).isSymbolicLink()).toBe(true);
      expect(existsSync(guarded)).toBe(true);
      const rootLink = join(outside, 'managed-link');
      symlinkSync(root, rootLink, 'dir');
      expect(
        (await pruneManagedRuntimeData({ dataRoot: rootLink, now })).skippedUnverifiedDirectories,
      ).toBe(1);
    },
  );

  test('invalid session metadata prevents any speculative discard', async () => {
    const root = fixtureRoot();
    const stale = cli(root);
    await session(nanoid(12), 'not a JSON ownership record');
    const result = await pruneManagedRuntimeData({ dataRoot: root, now });
    expect(result.referencesAvailable).toBe(false);
    expect(result.removedSessionCliHomes).toBe(0);
    expect(existsSync(stale)).toBe(true);
  });

  test('rename failure cannot fall back to in-place deletion; failed rm retains its aside', async () => {
    const root = fixtureRoot();
    const stale = cli(root);
    let rmCalls = 0;
    const refused = await pruneManagedRuntimeData({
      dataRoot: root,
      now,
      renameTree: (() => {
        throw new Error('fixture rename refused');
      }) as never,
      removeTree: async () => {
        rmCalls++;
      },
    });
    expect(refused.failedDirectories).toBe(1);
    expect(refused.removedSessionCliHomes).toBe(0);
    expect(rmCalls).toBe(0);
    expect(existsSync(stale)).toBe(true);
    let aside = '';
    const failed = await pruneManagedRuntimeData({
      dataRoot: root,
      now,
      removeTree: async (path) => {
        aside = path;
        throw new Error('fixture rm refused');
      },
    });
    expect(failed.failedDirectories).toBe(1);
    expect(failed.removedSessionCliHomes).toBe(0);
    expect(aside).not.toBe(stale);
    expect(existsSync(join(aside, 'AGENTS.md'))).toBe(true);
    expect((await pruneManagedRuntimeData({ dataRoot: root, now })).failedDirectories).toBe(1);
    expect((await managedRuntimeDataUsage({ dataRoot: root })).totalBytes).toBeGreaterThan(0);
  });

  test('pending is not removed, actual completion frees bytes and replacement original survives', async () => {
    const root = fixtureRoot();
    const stale = cli(root);
    const before = await managedRuntimeDataUsage({ dataRoot: root, force: true });
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let aside = '';
    let settled!: () => void;
    const completed = new Promise<void>((done) => {
      settled = done;
    });
    try {
      const pending = await pruneManagedRuntimeData({
        dataRoot: root,
        now,
        waitMs: 1,
        removeTree: async (path) => {
          aside = path;
          cleanup.push(completed);
          await gate;
          try {
            await rm(path, { recursive: true, force: true });
          } finally {
            settled();
          }
        },
      });
      expect(pending.pendingDirectories).toBe(1);
      expect(pending.removedSessionCliHomes).toBe(0);
      expect(existsSync(aside)).toBe(true);
      expect((await managedRuntimeDataUsage({ dataRoot: root, force: true })).totalBytes).toBe(
        before.totalBytes,
      );
      mkdirSync(stale);
      writeFileSync(join(stale, 'replacement'), 'new');
      release();
      await completed;
      await Bun.sleep(10);
      expect(existsSync(join(stale, 'replacement'))).toBe(true);
      expect(existsSync(aside)).toBe(false);
      expect((await managedRuntimeDataUsage({ dataRoot: root })).totalBytes).toBe(3);
    } finally {
      release();
    }
  });

  test('reports managed directory sizes largest first and sums the total', async () => {
    const root = fixtureRoot();
    mkdirSync(join(root, 'chat-repositories', 'nested'), { recursive: true });
    mkdirSync(join(root, 'codex-home'), { recursive: true });
    mkdirSync(join(root, 'empty-home'), { recursive: true });
    writeFileSync(join(root, 'chat-repositories', 'nested', 'checkout.bin'), Buffer.alloc(2048));
    writeFileSync(join(root, 'codex-home', 'sessions.jsonl'), Buffer.alloc(512));
    const usage = await managedRuntimeDataUsage({ dataRoot: root, force: true, now });
    expect(usage.totalBytes).toBe(2560);
    expect(usage.directories.map((entry) => entry.name)).toEqual([
      'chat-repositories',
      'codex-home',
      'empty-home',
    ]);
    expect(usage.directories.map((entry) => entry.bytes)).toEqual([2048, 512, 0]);
  });
});
