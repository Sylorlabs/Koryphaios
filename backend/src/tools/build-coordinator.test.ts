import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalizePath, isWindows } from '../runtime/platform';
import { discardTree } from '../runtime/discard-tree';
import { configureProjectCoordination } from '../kory/services/project-coordination';
import { buildPresence, coordinateBuild } from './build-coordinator';
import { BashTool } from './bash';

const roots: string[] = [];
function makeRoot() {
  const root = canonicalizePath(mkdtempSync(join(tmpdir(), 'kory-build-')));
  roots.push(root);
  return root;
}
afterEach(() => {
  configureProjectCoordination();
  for (const path of roots.splice(0)) discardTree(path);
});

function request(root: string) {
  return {
    sessionId: 's1',
    agentId: 'manager',
    callId: 'c1',
    root,
    cwd: root,
    command: 'bun run build',
    background: false,
    share: true,
    timeoutMs: 5000,
    policy: { mode: 'guarded' },
    canJoin: async () => true,
  };
}

const output = {
  callId: 'c1',
  name: 'bash',
  output: 'leader output',
  isError: false,
  durationMs: 1,
};

describe('build coordination', () => {
  test('four chats run one real approved foreground build, each receiving its own call id', async () => {
    if (isWindows()) return;
    const root = makeRoot();
    mkdirSync(join(root, 'dist'));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ scripts: { build: 'bun compile.js' } }),
    );
    writeFileSync(
      join(root, 'compile.js'),
      "import {appendFileSync} from 'node:fs'; appendFileSync('dist/count', '1'); await Bun.sleep(180); console.log('private log')",
    );
    const ids = ['chat-a', 'chat-b', 'chat-c', 'chat-d'];
    configureProjectCoordination({
      sessions: { listProjectPeers: async () => ids.map((id) => ({ id })) },
      canList: () => true,
    } as unknown as Parameters<typeof configureProjectCoordination>[0]);
    const tool = new BashTool();
    const results = await Promise.all(
      ids.map(async (id) =>
        tool.run(
          {
            sessionId: id,
            agentId: 'kory-manager',
            callerRole: 'manager',
            workingDirectory: root,
            isSandboxed: false,
            approvedToolCallIds: new Set([id]),
          },
          { id, name: 'bash', input: { command: 'bun run build', shareBuild: true } },
        ),
      ),
    );
    expect(results.map((r) => r.callId)).toEqual(ids);
    expect(results.map((r) => r.output).join(' ')).toContain('private log');
    expect(
      results.filter((r) => !r.isError && r.output.includes('Joined an identical')),
    ).toHaveLength(3);
    expect(results.filter((r) => r.output.includes('private log'))).toHaveLength(1);
    expect(readFileSync(join(root, 'dist/count'), 'utf8')).toBe('1');
  });

  test('different input or environment invalidates sharing; side effects and policy mismatches never join', async () => {
    const root = makeRoot();
    const req = request(root);
    const ready = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<number>();
    const leader = coordinateBuild(req, async (track) => {
      track(finish.promise);
      ready.resolve();
      await finish.promise;
      return output;
    });
    await ready.promise;
    expect(buildPresence('s1', 'manager')).toEqual({ shareBuild: true, command: req.command });
    const unexpected = async () => {
      throw new Error('second command started');
    };
    for (const changes of [
      { share: false },
      { background: true },
      { command: 'bun run build && echo deploy' },
      { policy: { mode: 'yolo' } },
      { command: 'npm run build' },
      { cwd: join(root, 'different') },
      { canJoin: async () => false },
    ]) {
      expect((await coordinateBuild({ ...req, ...changes }, unexpected)).isError).toBe(true);
    }
    const previous = process.env.NO_COLOR;
    try {
      process.env.NO_COLOR = 'changed-value';
      expect((await coordinateBuild(req, unexpected)).isError).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = previous;
    }
    const waiter = coordinateBuild(req, unexpected);
    writeFileSync(join(root, '.env'), 'edited while compiling');
    finish.resolve(0);
    expect(await leader).toEqual(output);
    expect((await waiter).isError).toBe(true);
  });

  test('leader stop leaves the gate held until reaped, waiter stop detaches independently', async () => {
    const req = request(makeRoot());
    const exit = Promise.withResolvers<number>();
    const ready = Promise.withResolvers<void>();
    const stop = new AbortController();
    const leader = coordinateBuild({ ...req, signal: stop.signal }, async (track) => {
      track(exit.promise);
      ready.resolve();
      await new Promise<void>((resolve) =>
        stop.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      return { ...output, output: 'Stopped by user' };
    });
    await ready.promise;
    const abort = new AbortController();
    const unexpected = async () => {
      throw new Error('second command started');
    };
    const follower = coordinateBuild({ ...req, signal: abort.signal }, unexpected);
    await Bun.sleep(1);
    abort.abort();
    expect((await follower).isError).toBe(true);
    stop.abort();
    expect((await leader).output).toContain('Stopped');
    const blocked = await coordinateBuild(
      { ...req, command: 'cargo build', share: false },
      unexpected,
    );
    expect(blocked.isError).toBe(true);
    exit.resolve(0);
    await Bun.sleep(1);
    expect(buildPresence('s1', 'manager')).toBeUndefined();
  });

  test('failure never returns a successful shared receipt and ordinary commands remain independent', async () => {
    const req = request(makeRoot());
    const leader = coordinateBuild(req, async (track) => {
      track(Promise.resolve(1));
      return { ...output, isError: true };
    });
    const waiter = coordinateBuild(req, async () => {
      throw new Error('second command started');
    });
    expect(
      await coordinateBuild({ ...req, command: 'pwd', share: false }, async () => output),
    ).toEqual(output);
    expect((await leader).isError).toBe(true);
    expect((await waiter).isError).toBe(true);
  });
});
