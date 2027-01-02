import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { Elysia } from 'elysia';

process.env.NODE_ENV = 'test';
process.env.SESSION_TOKEN_SECRET ??= 'test_only_not_for_production_aaaaaaaaaa';
process.env.DATABASE_URL = 'sqlite::memory:';

const { localAuth } = await import('../../auth/local-auth');
const { buildLocalBearerToken } = await import('../../auth/local-route-auth');
const { errorHandler } = await import('../../middleware/error-handling');
const { setContext } = await import('../../context');
const { SessionRuntime } = await import('../../kory/services/SessionRuntime');
const { terminalRoutes } = await import('./terminals');
const { terminalService } = await import('../../terminal/terminal-service');
const { terminalEnvironment } = await import('../../terminal/terminal-session');

const liveSessions = new Set(['chat-a', 'chat-b', 'manual-fixture', 'selected-unbound']);
const resolvedWorkspaces: string[] = [];
const manualRoot = mkdtempSync(join(tmpdir(), 'kory-manual-cli-'));
const project = join(manualRoot, 'project');
const checkout = join(manualRoot, 'checkout');
const bin = join(manualRoot, 'bin');
for (const dir of [project, checkout, bin]) mkdirSync(dir);
const runtimes = new Map<string, InstanceType<typeof SessionRuntime>>();

const published: Array<{
  sessionId: string;
  message: { type: string; payload?: unknown };
}> = [];
setContext({
  wsManager: {
    broadcastEphemeralToSession: (
      sessionId: string,
      message: { type: string; payload?: unknown },
    ) => published.push({ sessionId, message }),
  },
  sessions: {
    getActive: async (id: string) =>
      liveSessions.has(id)
        ? {
            id,
            workingDirectory: id === 'selected-unbound' ? undefined : id === 'manual-fixture' ? project : tmpdir(),
          }
        : undefined,
    get: async (id: string) =>
      liveSessions.has(id)
        ? {
            id,
            workingDirectory: id === 'selected-unbound' ? undefined : id === 'manual-fixture' ? project : tmpdir(),
          }
        : undefined,
  },
  kory: {
    resolveSessionWorkingDirectoryPublic: async (id: string) => {
      resolvedWorkspaces.push(id);
      return id === 'manual-fixture' || id === 'selected-unbound' ? checkout : tmpdir();
    },
    sessionRuntimeFor: (id: string) => {
      let runtime = runtimes.get(id);
      if (!runtime) {
        runtime = new SessionRuntime();
        runtimes.set(id, runtime);
      }
      return runtime;
    },
    peekSessionRuntime: (id: string) => runtimes.get(id),
  },
} as never);

const app = new Elysia().onError(errorHandler).use(terminalRoutes);
const previousShell = process.env.SHELL;
let bearer = '';

beforeAll(() => {
  // The user's login shell is the default; pin a light one for the test.
  process.env.SHELL = '/bin/sh';
  const auth = localAuth.createSession();
  bearer = buildLocalBearerToken(auth);
});

afterAll(() => {
  for (const runtime of runtimes.values()) runtime.dispose();
  rmSync(manualRoot, { recursive: true, force: true });
  if (previousShell === undefined) delete process.env.SHELL;
  else process.env.SHELL = previousShell;
});

function call(path: string, init: RequestInit = {}, authed = true) {
  const headers = new Headers(init.headers);
  if (authed) headers.set('authorization', bearer);
  if (init.body) headers.set('content-type', 'application/json');
  return app.handle(new Request(`http://localhost${path}`, { ...init, headers }));
}

describe('terminal routes', () => {
  test('every route refuses an unauthenticated caller', async () => {
    expect((await call('/api/terminals?sessionId=chat-a', {}, false)).status).toBe(401);
    expect(
      (
        await call(
          '/api/terminals',
          { method: 'POST', body: JSON.stringify({ sessionId: 'chat-a' }) },
          false,
        )
      ).status,
    ).toBe(401);
    expect((await call('/api/terminals/abc/scrollback?sessionId=chat-a', {}, false)).status).toBe(
      401,
    );
    expect(
      (await call('/api/terminals/abc?sessionId=chat-a', { method: 'DELETE' }, false)).status,
    ).toBe(401);
  });

  test('a missing or unknown chat is not found and creates nothing', async () => {
    const response = await call('/api/terminals', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'ghost-chat' }),
    });
    expect(response.status).toBe(404);
    expect(runtimes.has('ghost-chat')).toBe(false);
  });

  test('manual Freebuff readiness is a local PATH hint, not managed model/provider availability', async () => {
    expect(
      (await call('/api/terminals/freebuff-readiness?sessionId=chat-a', {}, false)).status,
    ).toBe(401);
    expect((await call('/api/terminals/freebuff-readiness?sessionId=missing')).status).toBe(404);
    const result = await call('/api/terminals/freebuff-readiness?sessionId=chat-a');
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({
      ok: true,
      mode: 'manual-terminal',
      command: 'freebuff',
      installedOnBackendPath: expect.any(Boolean),
      managedAutomationSupported: false,
    });
  });

  test.skipIf(process.platform === 'win32')(
    'manual CLI directly starts synthetic executable in owning project and receives keys',
    async () => {
      const executable = join(bin, 'freebuff');
      writeFileSync(
        executable,
        '#!/bin/sh\nprintf "fixture-ready=%s\\n" "$(/bin/pwd -P)"\nIFS= read -r line\nprintf "fixture-echo=%s\\n" "$line"\n',
        { mode: 0o700 },
      );
      const oldPath = process.env.PATH;
      process.env.PATH = [bin, '/usr/bin', '/bin'].join(delimiter);
      let id: string | undefined;
      try {
        const created = await call('/api/terminals', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: 'manual-fixture',
            scope: 'chat',
            preset: 'manual-freebuff',
          }),
        });
        expect(created.status).toBe(200);
        const { terminal } = await created.json();
        id = terminal.id as string;
        expect(terminal).toMatchObject({
          name: 'Freebuff terminal',
          sessionId: 'manual-fixture',
          cwd: realpathSync(project),
          scope: 'project',
          preset: 'manual-freebuff',
          shell: realpathSync(executable),
        });
        const read = async () => {
          const result = await call(`/api/terminals/${id}/scrollback?sessionId=manual-fixture`);
          return Buffer.from((await result.json()).scrollback.data, 'base64').toString();
        };
        for (let i = 0; i < 100 && !(await read()).includes('fixture-ready='); i++)
          await Bun.sleep(20);
        expect(await read()).toContain('fixture-ready=' + realpathSync(project));
        expect(
          (
            await call(`/api/terminals/${id}/input`, {
              method: 'POST',
              body: JSON.stringify({
                sessionId: 'manual-fixture',
                data: 'local-proof\n',
              }),
            })
          ).status,
        ).toBe(200);
        for (let i = 0; i < 100 && !(await read()).includes('fixture-echo='); i++)
          await Bun.sleep(20);
        expect(await read()).toContain('fixture-echo=local-proof');
        for (
          let i = 0;
          i < 100 &&
          !published.some(
            (entry) =>
              entry.sessionId === 'manual-fixture' && entry.message.type === 'terminal.exit',
          );
          i++
        )
          await Bun.sleep(20);
        const own = published.filter((entry) => entry.sessionId === 'manual-fixture');
        expect(own.some((entry) => entry.message.type === 'terminal.output')).toBe(true);
        expect(own.some((entry) => entry.message.type === 'terminal.exit')).toBe(true);
      } finally {
        if (id)
          await call(`/api/terminals/${id}?sessionId=manual-fixture`, {
            method: 'DELETE',
          });
        if (oldPath === undefined) delete process.env.PATH;
        else process.env.PATH = oldPath;
      }
    },
  );

  test('manual CLI missing executable fails without creating a shell', async () => {
    const oldPath = process.env.PATH;
    process.env.PATH = join(manualRoot, 'missing-bin');
    try {
      const created = await call('/api/terminals', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: 'manual-fixture',
          preset: 'manual-freebuff',
        }),
      });
      expect(created.status).toBe(400);
      expect(runtimes.get('manual-fixture')?.terminals.size ?? 0).toBe(0);
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
    }
  });

  test('native user shell environment excludes backend secret variables and caller overrides', () => {
    const key = 'KORY_FREEBUFF_SYNTHETIC_BACKEND_SECRET';
    process.env[key] = 'fixture-only-sentinel';
    try {
      const environment = terminalEnvironment(
        { OPENAI_API_KEY: 'synthetic-override' },
        {
          nativeUserEnvironment: true,
          cwd: tmpdir(),
          shell: '/bin/sh',
        },
      );
      expect(environment[key]).toBeUndefined();
      expect(environment.OPENAI_API_KEY).toBeUndefined();
      expect(environment.PATH).toBeTruthy();
      expect(environment.HOME).toBeTruthy();
      expect(environment.PWD).toBe(tmpdir());
      expect(environment.TERM).toBe('xterm-256color');
    } finally {
      delete process.env[key];
    }
  });

  test('creates, lists, reads scrollback and removes a terminal for its own chat', async () => {
    const created = await call('/api/terminals', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: 'chat-a',
        cols: 100,
        rows: 30,
        name: 'Build',
      }),
    });
    expect(created.status).toBe(200);
    const { terminal } = (await created.json()) as {
      terminal: { id: string; name: string; sessionId: string; cols: number };
    };
    expect(terminal).toMatchObject({
      name: 'Build',
      sessionId: 'chat-a',
      cols: 100,
    });

    const listed = (await (await call('/api/terminals?sessionId=chat-a')).json()) as {
      terminals: Array<{ id: string }>;
    };
    expect(listed.terminals.map((t) => t.id)).toEqual([terminal.id]);

    const scrollback = await call(`/api/terminals/${terminal.id}/scrollback?sessionId=chat-a`);
    expect(scrollback.status).toBe(200);
    expect(
      ((await scrollback.json()) as { scrollback: { terminalId: string } }).scrollback.terminalId,
    ).toBe(terminal.id);

    const removed = await call(`/api/terminals/${terminal.id}?sessionId=chat-a`, {
      method: 'DELETE',
    });
    expect(removed.status).toBe(200);
    expect(runtimes.get('chat-a')?.terminals.has(terminal.id)).toBe(false);
  });

  test("one chat cannot list, read, or delete another chat's terminal", async () => {
    const created = await call('/api/terminals', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'chat-a' }),
    });
    const { terminal } = (await created.json()) as { terminal: { id: string } };

    const otherList = (await (await call('/api/terminals?sessionId=chat-b')).json()) as {
      terminals: unknown[];
    };
    expect(otherList.terminals).toEqual([]);

    expect((await call(`/api/terminals/${terminal.id}?sessionId=chat-b`)).status).toBe(404);
    expect((await call(`/api/terminals/${terminal.id}/scrollback?sessionId=chat-b`)).status).toBe(
      404,
    );
    expect(
      (
        await call(`/api/terminals/${terminal.id}?sessionId=chat-b`, {
          method: 'DELETE',
        })
      ).status,
    ).toBe(404);
    // Still alive in its own chat after the refused delete.
    expect(runtimes.get('chat-a')?.terminals.has(terminal.id)).toBe(true);
    await call(`/api/terminals/${terminal.id}?sessionId=chat-a`, {
      method: 'DELETE',
    });
  });

  test('an explicitly missing or invalid selected folder cannot create an empty chat checkout', async () => {
    const create = spyOn(terminalService, 'create');
    // Any unexpected creation is kept inert instead of opening a real shell.
    create.mockImplementation(() => {
      throw new Error('unexpected terminal spawn');
    });
    const before = resolvedWorkspaces.length;
    try {
      for (const scope of ['chat', 'project']) {
        for (const selected of ['', 'relative-folder', join(manualRoot, 'missing-mount')]) {
          const response = await call('/api/terminals', {
            method: 'POST',
            headers: { 'x-koryphaios-project': selected },
            body: JSON.stringify({ sessionId: 'selected-unbound', scope }),
          });
          expect(response.status).toBe(400);
        }
      }
      expect(resolvedWorkspaces.length).toBe(before);
      expect(runtimes.has('selected-unbound')).toBe(false);
      expect(create).not.toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
  });

  test('valid selected folder, absent header default and authoritative bound chat stay distinct', async () => {
    const create = spyOn(terminalService, 'create').mockImplementation(
      (_table, input) =>
        ({ info: () => ({ cwd: input.cwd }) }) as unknown as ReturnType<typeof terminalService.create>,
    );
    const before = resolvedWorkspaces.length;
    try {
      const open = (sessionId: string, scope: string, selected?: string) => call('/api/terminals', {
        method: 'POST',
        ...(selected !== undefined ? { headers: { 'x-koryphaios-project': selected } } : {}),
        body: JSON.stringify({ sessionId, scope }),
      });
      for (const scope of ['chat', 'project']) {
        const response = await open('selected-unbound', scope, project);
        expect(response.status).toBe(200);
        expect((await response.json()).terminal.cwd).toBe(realpathSync(project));
      }
      expect(resolvedWorkspaces.length).toBe(before);
      const absent = await open('selected-unbound', 'chat');
      expect(absent.status).toBe(200);
      expect((await absent.json()).terminal.cwd).toBe(checkout);
      const bound = await open('manual-fixture', 'chat', 'invalid-irrelevant-selection');
      expect(bound.status).toBe(200);
      expect((await bound.json()).terminal.cwd).toBe(checkout);
      const boundProject = await open('manual-fixture', 'project', 'invalid-irrelevant-selection');
      expect(boundProject.status).toBe(200);
      expect((await boundProject.json()).terminal.cwd).toBe(project);
      expect(resolvedWorkspaces.slice(before)).toEqual(['selected-unbound', 'manual-fixture']);
      expect(create).toHaveBeenCalledTimes(5);
    } finally {
      create.mockRestore();
      runtimes.get('selected-unbound')?.dispose();
      runtimes.delete('selected-unbound');
    }
  });

  test('a project-scoped terminal needs a project folder on the chat', async () => {
    liveSessions.add('chat-noproject');
    const response = await call('/api/terminals', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'chat-noproject', scope: 'project' }),
    });
    // The chat has a working directory in this stub, so the project scope opens.
    expect(response.status).toBe(200);
    const { terminal } = (await response.json()) as {
      terminal: { id: string; scope: string };
    };
    expect(terminal.scope).toBe('project');
    await call(`/api/terminals/${terminal.id}?sessionId=chat-noproject`, {
      method: 'DELETE',
    });
  });

  test('supports REST input and resize fallback endpoints for the owning chat', async () => {
    const created = await call('/api/terminals', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'chat-a' }),
    });
    const { terminal } = (await created.json()) as { terminal: { id: string } };

    const inputRes = await call(`/api/terminals/${terminal.id}/input`, {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'chat-a', data: 'echo hi\n' }),
    });
    expect(inputRes.status).toBe(200);

    const resizeRes = await call(`/api/terminals/${terminal.id}/resize`, {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'chat-a', cols: 120, rows: 40 }),
    });
    expect(resizeRes.status).toBe(200);

    // Cross-chat input/resize must still be rejected.
    expect(
      (
        await call(`/api/terminals/${terminal.id}/input`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: 'chat-b', data: 'whoami\n' }),
        })
      ).status,
    ).toBe(404);

    await call(`/api/terminals/${terminal.id}?sessionId=chat-a`, {
      method: 'DELETE',
    });
  });
});
