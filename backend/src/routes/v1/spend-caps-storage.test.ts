import { afterEach, beforeAll, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nanoid } from 'nanoid';
import { Elysia } from 'elysia';
import { initDb } from '../../db';
import { errorHandler } from '../../middleware/error-handling';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { createSpendCapsRoutes } from './spend-caps';

const roots: string[] = [];
beforeAll(async () => {
  await initDb();
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kory-storage-route-fixture-')));
  roots.push(root);
  const cli = join(root, 'devin-home', nanoid(12));
  const run = join(root, 'freebuff-runs', '1234567890123-abcdef0123456789');
  const date = new Date(Date.now() - 40 * 86_400_000);
  for (const [directory, size] of [
    [cli, 4096],
    [run, 512],
  ] as const) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'AGENTS.md'), Buffer.alloc(size));
    utimesSync(join(directory, 'AGENTS.md'), date, date);
    utimesSync(directory, date, date);
  }
  return { root, cli, run };
}

function route(dataRoot: string, options: Parameters<typeof createSpendCapsRoutes>[0] = {}) {
  const app = new Elysia()
    .onError(errorHandler)
    .use(createSpendCapsRoutes({ ...options, dataRoot }));
  const bearer = buildLocalBearerToken(localAuth.createSession());
  return async (path: string, method = 'GET', authenticated = true) =>
    app.handle(
      new Request('http://localhost/api/spend-caps/storage' + path, {
        method,
        headers: authenticated ? { authorization: bearer } : {},
      }),
    );
}

test('authenticated actual prune removes only fixture data; fresh usage includes preserved Freebuff', async () => {
  const { root, cli, run } = fixture();
  const request = route(root);
  expect((await request('/prune', 'POST', false)).status).toBe(401);
  expect(existsSync(cli)).toBe(true);
  expect((await (await request('?force=1')).json()).storage.totalBytes).toBe(4608);
  const unrelated = fixture();
  const response = await request('/prune?dataRoot=' + encodeURIComponent(unrelated.root), 'POST');
  expect(existsSync(unrelated.cli)).toBe(true);
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result.pruned).toMatchObject({
    removedSessionCliHomes: 1,
    removedRunRoots: 0,
    pendingDirectories: 0,
    failedDirectories: 0,
    skippedUnverifiedRunRoots: 1,
  });
  expect(result.storage.totalBytes).toBe(512);
  expect(existsSync(cli)).toBe(false);
  expect(existsSync(run)).toBe(true);
  expect((await (await request('?force=1')).json()).storage.totalBytes).toBe(512);
});

test('actual authenticated route exposes failed rename, no successful removal or usage reduction', async () => {
  const { root, cli } = fixture();
  const request = route(root, {
    renameTree: (() => {
      throw new Error('fixture denial');
    }) as never,
  });
  const result = await (await request('/prune', 'POST')).json();
  expect(result.pruned).toMatchObject({
    removedSessionCliHomes: 0,
    failedDirectories: 1,
    pendingDirectories: 0,
  });
  expect(result.storage.totalBytes).toBe(4608);
  expect(existsSync(cli)).toBe(true);
});

test('actual authenticated route reports pending and refresh measures completed removal', async () => {
  const { root } = fixture();
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  let removed!: () => void;
  const completed = new Promise<void>((done) => {
    removed = done;
  });
  let started = false;
  const request = route(root, {
    waitMs: 1,
    removeTree: async (path) => {
      started = true;
      await gate;
      try {
        await rm(path, { recursive: true, force: true });
      } finally {
        removed();
      }
    },
  });
  try {
    const result = await (await request('/prune', 'POST')).json();
    expect(result.pruned).toMatchObject({ removedSessionCliHomes: 0, pendingDirectories: 1 });
    expect(result.storage.totalBytes).toBe(4608);
    release();
    await completed;
    await Bun.sleep(10);
    expect((await (await request('?force=1')).json()).storage.totalBytes).toBe(512);
  } finally {
    release();
    if (started) await completed;
  }
});
