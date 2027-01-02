import { describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_NOTE_TOOL_PERMISSIONS } from '@koryphaios/shared';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { localAuth } from '../../auth/local-auth';
import { initTools } from '../../bootstrap';
import { setContext } from '../../context';
import {
  KORY_CODER_TOOL_WHITELIST,
  KORY_CRITIC_TOOL_WHITELIST,
  KORY_MANAGER_TOOL_WHITELIST,
  KORY_TOOL_WHITELIST,
  KORY_WORKER_TOOL_WHITELIST,
  KimiCodeCliBridge,
  koryToolWhitelistForRole,
} from '../../providers/cli-bridges';
import { KORY_TOOLS, toolsForRole } from '../../providers/kory-mcp-bridge';
import type { ToolRegistry } from '../../tools/registry';
import { saveNotesAgentPermissions } from '../../notes/notes-settings';
import { mcpBridgeRoutes } from './mcp-bridge';
import { recordRequestTimeoutControl } from '../../runtime/request-idle-timeout';
import {
  createKoryBridgeGrantLease,
  signedBridgeHeadersFromFile,
  withBridgeWorkspace,
} from '../../providers/bridge-grant';

const ROLES = ['manager', 'worker', 'critic', 'coder'] as const;
type Role = (typeof ROLES)[number];

const MUTATING_TOOLS = [
  'record_work_note',
  'create_note',
  'set_note_property',
  'set_note_icon',
  'update_note',
  'delete_note',
  'link_notes',
  'unlink_notes',
  'ghost_commit',
] as const;

const READ_ONLY_NOTE_TOOLS = [
  'read_note',
  'recall_notes',
  'search_notes',
  'list_notes',
  'get_note_backlinks',
  'get_note_graph_summary',
  'get_note_properties',
  'query_note_base',
  'render_note',
] as const;

const prefixed = (name: string) => `kory__${name}`;
const sorted = (values: Iterable<string>) => [...values].sort();

async function authoritativeRegistry(): Promise<ToolRegistry> {
  // Tool construction does not invoke provider methods. This deliberately uses
  // bootstrap's registry builder so the regression cannot pass with a hand-built
  // subset that omits tools or misstates their roles.
  return initTools({} as never);
}

function authorizationFor(sessionId: string, role: string): string {
  return buildLocalBearerToken(localAuth.createSession([`mcp:${sessionId}:${role}`]));
}

describe('MCP bridge role authority', () => {
  test('authorized tools can wait longer than the HTTP listener idle timeout', async () => {
    const sessionId = 'mcp-long-tool-session';
    const lease = createKoryBridgeGrantLease(sessionId, 'manager');
    const grant = lease.grant(['mcp:execute']);
    setContext({
      tools: {
        isAllowedForRole: () => true,
        execute: async (ctx: { signal: AbortSignal }) => {
          // Bun rounds small idle limits to its socket timer's four-second tick.
          await Bun.sleep(4_500);
          ctx.signal.throwIfAborted();
          return { output: 'approval received', isError: false, durationMs: 4_500 };
        },
      },
      sessions: { getActive: async () => ({ id: sessionId, workingDirectory: tmpdir() }) },
      goals: { list: async () => [] },
      kory: {
        hasActiveSessionExecution: () => true,
        resolveSessionWorkingDirectoryPublic: async () => tmpdir(),
        isWorkspaceRebindPending: () => false,
        bridgeAgentTools: () => ({}),
      },
    } as never);
    const app = new Elysia().use(mcpBridgeRoutes);
    const listener = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 1,
      fetch(request, server) {
        recordRequestTimeoutControl(request, server);
        return app.handle(request);
      },
    });
    try {
      const path = '/api/v1/mcp-bridge/execute';
      const body = {
        sessionId,
        role: 'manager',
        toolName: 'ask_user',
        input: { question: 'Proceed?' },
        target: { kind: 'local', backendId: 'local' },
      };
      const response = await fetch(new URL(path, listener.url), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...signedBridgeHeadersFromFile(grant.path, 'mcp', 'POST', path, body),
        },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        output: 'approval received',
        isError: false,
      });
    } finally {
      await listener.stop(true);
      lease.cleanup();
    }
  }, 10_000);

  test('matches every catalog name and advertised role set to the bootstrap ToolRegistry', async () => {
    const registry = await authoritativeRegistry();
    const catalogNames = KORY_TOOLS.map((tool) => tool.name.replace(/^kory__/, ''));
    const registryNames = registry.getAll().map((tool) => tool.name);

    expect(new Set(catalogNames).size).toBe(catalogNames.length);
    expect(sorted(catalogNames)).toEqual(sorted(registryNames));

    const exportedWhitelists: Record<Role, string[]> = {
      manager: KORY_MANAGER_TOOL_WHITELIST,
      worker: KORY_WORKER_TOOL_WHITELIST,
      critic: KORY_CRITIC_TOOL_WHITELIST,
      coder: KORY_CODER_TOOL_WHITELIST,
    };
    expect(KORY_TOOL_WHITELIST).toBe(KORY_MANAGER_TOOL_WHITELIST);

    for (const role of ROLES) {
      const expected = registry
        .getAll()
        .filter((tool) => registry.isAllowedForRole(tool.name, role))
        .map((tool) => prefixed(tool.name));
      const catalog = toolsForRole(role).map((tool) => tool.name);

      expect(sorted(catalog)).toEqual(sorted(expected));
      expect(sorted(exportedWhitelists[role])).toEqual(sorted(expected));
      expect(sorted(koryToolWhitelistForRole(role))).toEqual(sorted(expected));

      for (const name of registryNames) {
        expect(catalog.includes(prefixed(name))).toBe(registry.isAllowedForRole(name, role));
      }
    }

    expect(toolsForRole('auditor')).toEqual([]);
    expect(koryToolWhitelistForRole('auditor')).toEqual([]);

    const kimiBridge = new KimiCodeCliBridge();
    for (const role of ['manager', 'worker', 'critic'] as const) {
      const toolDefs = registry.getToolDefsForRole(role);
      const config = kimiBridge.buildAgentConfig({
        provider: 'kimicode',
        role,
        sandbox: undefined,
        workingDirectory: '/tmp',
        sessionId: 'kimi-role-parity',
        systemPrompt: '',
        tools: toolDefs,
      });
      expect(config?.allowedTools).toEqual(toolDefs.map((tool) => tool.name));
      expect(config?.allowedTools.some((name) => name.startsWith('kory__'))).toBe(false);
    }

    for (const name of MUTATING_TOOLS) {
      expect(registry.isAllowedForRole(name, 'critic')).toBe(false);
      expect(registry.isAllowedForRole(name, 'worker')).toBe(true);
      expect(registry.isAllowedForRole(name, 'coder')).toBe(true);
      expect(registry.isAllowedForRole(name, 'manager')).toBe(true);
    }
    for (const name of READ_ONLY_NOTE_TOOLS) {
      expect(registry.isAllowedForRole(name, 'critic')).toBe(true);
    }
  });

  test('/execute enforces the same decision for every bootstrapped tool and role', async () => {
    const registry = await authoritativeRegistry();
    const sessionId = 'mcp-role-parity-session';
    const executed: Array<{ agentId: string | undefined; name: string }> = [];
    setContext({
      tools: {
        getToolDefsForRole: (role: Role) => registry.getToolDefsForRole(role),
        isAllowedForRole: (name: string, role: Role) => registry.isAllowedForRole(name, role),
        execute: async (ctx: { agentId?: string }, call: { name: string }) => {
          executed.push({ agentId: ctx.agentId, name: call.name });
          return {
            callId: 'role-parity',
            name: call.name,
            output: 'stubbed-authorized-execution',
            isError: false,
            durationMs: 0,
          };
        },
      },
      sessions: {
        get: async (id: string) =>
          id === sessionId ? { id, workingDirectory: '/tmp' } : undefined,
        getActive: async (id: string) =>
          id === sessionId ? { id, workingDirectory: '/tmp' } : undefined,
      },
      goals: { list: async () => [] },
      kory: {
        resolveSessionWorkingDirectoryPublic: async () => '/tmp',
        requestToolApproval: async () => 'Allow',
        hasActiveSessionExecution: () => true,
        tryAcquireSessionMutationBarrier: () => null,
        isWorkspaceRebindPending: () => false,
        bridgeAgentTools: () => ({}),
        markWorkspaceMutatedThisTurn: () => undefined,
      },
    } as never);

    const app = new Elysia()
      .onError(({ error, set }) => {
        const operational = error as {
          statusCode?: number;
          code?: string;
          message?: string;
        };
        set.status = operational.statusCode ?? 500;
        return {
          ok: false,
          code: operational.code ?? 'INTERNAL_ERROR',
          error: operational.message ?? String(error),
        };
      })
      .use(mcpBridgeRoutes);
    const execute = (role: string, toolName: string, authorization: string) =>
      app.handle(
        new Request('http://localhost/api/v1/mcp-bridge/execute', {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, toolName, input: {}, role }),
        }),
      );
    const catalog = (role: string, authorization: string) =>
      app.handle(
        new Request('http://localhost/api/v1/mcp-bridge/catalog', {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, role }),
        }),
      );

    let expectedExecutions = 0;
    for (const role of ROLES) {
      const authorization = authorizationFor(sessionId, role);
      const catalogResponse = await catalog(role, authorization);
      expect(catalogResponse.status).toBe(200);
      expect(await catalogResponse.json()).toEqual({
        ok: true,
        tools: registry.getToolDefsForRole(role).map((tool) => ({
          ...tool,
          name: prefixed(tool.name),
        })),
      });
      for (const tool of registry.getAll()) {
        // Critic execution additionally requires a signed, host-owned active
        // disposable workspace grant. Local role tokens only expose metadata.
        const allowed = role !== 'critic' && registry.isAllowedForRole(tool.name, role);
        const response = await execute(role, tool.name, authorization);
        expect(response.status).toBe(allowed ? 200 : 403);
        const body = (await response.json()) as Record<string, unknown>;
        if (allowed) {
          expectedExecutions++;
          expect(body).toMatchObject({
            ok: true,
            output: 'stubbed-authorized-execution',
            isError: false,
          });
        } else {
          expect(body).toMatchObject({
            ok: false,
            code: 'ACCESS_DENIED',
            error:
              role === 'critic' && registry.isAllowedForRole(tool.name, role)
                ? 'Critic calls require an active host-bound review grant'
                : `${role} is not allowed to call ${tool.name}`,
          });
        }
      }
    }
    expect(executed).toHaveLength(expectedExecutions);
    expect(
      executed
        .filter(({ name }) => name === 'record_work_note')
        .map(({ agentId }) => agentId)
        .sort(),
    ).toEqual(['mcp-bridge:coder', 'mcp-bridge:manager', 'mcp-bridge:worker']);

    // Direct custom-tool transports may retain the catalog's presentation
    // prefix. The route must normalize it before role authorization, just as
    // the stdio MCP bridge does.
    const prefixedRename = await execute(
      'manager',
      'kory__rename_session',
      authorizationFor(sessionId, 'manager'),
    );
    expect(prefixedRename.status).toBe(200);
    expect(executed.at(-1)?.name).toBe('rename_session');

    const unknownRole = await execute(
      'auditor',
      'read_file',
      authorizationFor(sessionId, 'auditor'),
    );
    expect(unknownRole.status).toBe(400);
    expect(await unknownRole.json()).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      error: 'A valid CLI role is required',
    });
    const unknownCatalogRole = await catalog('auditor', authorizationFor(sessionId, 'auditor'));
    expect(unknownCatalogRole.status).toBe(400);
  }, 20_000);

  test('Notes block permission removes record_work_note from catalog and execution', async () => {
    const registry = await authoritativeRegistry();
    const projectRoot = mkdtempSync(join(tmpdir(), 'kory-mcp-work-note-role-'));
    const sessionId = 'mcp-work-note-block-session';
    let executed = false;
    try {
      saveNotesAgentPermissions(projectRoot, {
        preset: 'custom',
        tools: { ...DEFAULT_NOTE_TOOL_PERMISSIONS, record_work_note: 'block' },
      });
      setContext({
        tools: {
          getToolDefsForRole: (role: Role) => registry.getToolDefsForRole(role),
          isAllowedForRole: (name: string, role: Role) => registry.isAllowedForRole(name, role),
          execute: async () => {
            executed = true;
            return {
              callId: 'must-not-run',
              name: 'record_work_note',
              output: 'must not run',
              isError: false,
              durationMs: 0,
            };
          },
        },
        sessions: {
          get: async (id: string) =>
            id === sessionId ? { id, workingDirectory: projectRoot } : undefined,
          getActive: async (id: string) =>
            id === sessionId ? { id, workingDirectory: projectRoot } : undefined,
        },
        goals: { list: async () => [] },
        kory: {
          resolveSessionWorkingDirectoryPublic: async () => projectRoot,
          requestToolApproval: async () => 'Allow',
          hasActiveSessionExecution: () => true,
          tryAcquireSessionMutationBarrier: () => null,
          isWorkspaceRebindPending: () => false,
          bridgeAgentTools: () => ({}),
          markWorkspaceMutatedThisTurn: () => undefined,
        },
      } as never);
      const app = new Elysia()
        .onError(({ error, set }) => {
          const operational = error as {
            statusCode?: number;
            code?: string;
            message?: string;
          };
          set.status = operational.statusCode ?? 500;
          return {
            ok: false,
            code: operational.code ?? 'INTERNAL_ERROR',
            error: operational.message ?? String(error),
          };
        })
        .use(mcpBridgeRoutes);
      const authorization = authorizationFor(sessionId, 'worker');
      const catalog = await app.handle(
        new Request('http://localhost/api/v1/mcp-bridge/catalog', {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, role: 'worker' }),
        }),
      );
      const catalogBody = (await catalog.json()) as { tools: Array<{ name: string }> };
      expect(catalog.status).toBe(200);
      expect(catalogBody.tools.map((tool) => tool.name)).not.toContain('kory__record_work_note');

      const execute = await app.handle(
        new Request('http://localhost/api/v1/mcp-bridge/execute', {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId,
            role: 'worker',
            toolName: 'record_work_note',
            input: { title: 'Blocked', summary: 'Must not write', status: 'blocked' },
          }),
        }),
      );
      expect(execute.status).toBe(403);
      expect(await execute.json()).toMatchObject({
        ok: false,
        code: 'ACCESS_DENIED',
        error: 'worker is not allowed to call record_work_note',
      });
      expect(executed).toBe(false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('signed workspace grant succeeds on in-place folder chats and blocks outside roots', async () => {
    const registry = await authoritativeRegistry();
    const projectRoot = mkdtempSync(join(tmpdir(), 'kory-mcp-inplace-folder-'));
    const outsideRoot = mkdtempSync(join(tmpdir(), 'kory-mcp-outside-folder-'));
    const subdir = join(projectRoot, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    const sessionId = 'mcp-inplace-folder-session';
    const validLease = createKoryBridgeGrantLease(sessionId, 'manager');
    const outsideLease = createKoryBridgeGrantLease(sessionId, 'manager');
    const grantWithRoot = async (root: string, lease: typeof validLease) => {
      for await (const grant of withBridgeWorkspace(
        root,
        (async function* () {
          yield lease.grant(['mcp:execute']);
        })(),
      )) {
        return grant;
      }
      throw new Error('unreachable');
    };
    try {
      setContext({
        tools: {
          getToolDefsForRole: (role: Role) => registry.getToolDefsForRole(role),
          isAllowedForRole: (name: string, role: Role) => registry.isAllowedForRole(name, role),
          execute: async () => ({
            callId: 'inplace-ok',
            name: 'read_file',
            output: 'read-ok',
            isError: false,
            durationMs: 0,
          }),
        },
        sessions: {
          get: async (id: string) =>
            id === sessionId ? { id, workingDirectory: projectRoot } : undefined,
          getActive: async (id: string) =>
            id === sessionId ? { id, workingDirectory: projectRoot } : undefined,
        },
        goals: { list: async () => [] },
        kory: {
          resolveSessionWorkingDirectoryPublic: async () => projectRoot,
          requestToolApproval: async () => 'Allow',
          hasActiveSessionExecution: () => true,
          tryAcquireSessionMutationBarrier: () => null,
          isWorkspaceRebindPending: () => false,
          bridgeAgentTools: () => ({}),
          markWorkspaceMutatedThisTurn: () => undefined,
        },
      } as never);
      const app = new Elysia()
        .onError(({ error, set }) => {
          const operational = error as { statusCode?: number; code?: string; message?: string };
          set.status = operational.statusCode ?? 500;
          return {
            ok: false,
            code: operational.code ?? 'INTERNAL_ERROR',
            error: operational.message ?? String(error),
          };
        })
        .use(mcpBridgeRoutes);

      const validGrant = await grantWithRoot(subdir, validLease);
      const validBody = {
        sessionId,
        role: 'manager',
        toolName: 'read_file',
        input: { path: 'README.md' },
        target: { kind: 'local', backendId: 'local' },
      };
      const okResp = await app.handle(
        new Request('http://localhost/api/v1/mcp-bridge/execute', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...signedBridgeHeadersFromFile(
              validGrant.path,
              'mcp',
              'POST',
              '/api/v1/mcp-bridge/execute',
              validBody,
            ),
          },
          body: JSON.stringify(validBody),
        }),
      );
      expect(okResp.status).toBe(200);
      expect(await okResp.json()).toMatchObject({ ok: true, output: 'read-ok', isError: false });

      const outsideGrant = await grantWithRoot(outsideRoot, outsideLease);
      const deniedResp = await app.handle(
        new Request('http://localhost/api/v1/mcp-bridge/execute', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...signedBridgeHeadersFromFile(
              outsideGrant.path,
              'mcp',
              'POST',
              '/api/v1/mcp-bridge/execute',
              validBody,
            ),
          },
          body: JSON.stringify(validBody),
        }),
      );
      expect(deniedResp.status).toBe(403);
      expect(await deniedResp.json()).toMatchObject({
        ok: false,
        code: 'ACCESS_DENIED',
        error: 'CLI workspace grant does not belong to this chat',
      });
    } finally {
      validLease.cleanup();
      outsideLease.cleanup();
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });

  test('auxiliary compaction sessions resolve the parent chat with an empty catalog and no execution', async () => {
    // Compaction (and the tool-output summarizer and CLI web research) run
    // through the selected provider under a synthetic child session id
    // derived from the real chat, so provider-native state stays isolated.
    // The bridge catalog must resolve that id to the parent chat instead of
    // demanding a chat that does not exist, and must hand out no tools: the
    // summarizer prompt is self-contained and its transcript is untrusted.
    const parentSessionId = 'mcp-aux-parent-session';
    const auxiliaryIds = [
      `${parentSessionId}:compaction:cmp-aux-test`,
      `${parentSessionId}:tool-summary`,
      `${parentSessionId}:web-search:freebuff`,
    ];
    const leases = auxiliaryIds.map((id) => createKoryBridgeGrantLease(id, 'manager'));
    let executed = false;
    try {
      setContext({
        tools: {
          // Must never be consulted: an auxiliary catalog is empty by rule.
          getToolDefsForRole: () => [],
          isAllowedForRole: () => true,
          execute: async () => {
            executed = true;
            return {
              callId: 'aux-must-not-run',
              name: 'read_file',
              output: 'must not run',
              isError: false,
              durationMs: 0,
            };
          },
        },
        sessions: {
          get: async (id: string) =>
            id === parentSessionId ? { id, workingDirectory: '/tmp' } : undefined,
          getActive: async (id: string) =>
            id === parentSessionId ? { id, workingDirectory: '/tmp' } : undefined,
        },
        goals: { list: async () => [] },
        kory: {
          resolveSessionWorkingDirectoryPublic: async () => '/tmp',
          requestToolApproval: async () => 'Allow',
          hasActiveSessionExecution: () => true,
          tryAcquireSessionMutationBarrier: () => null,
          isWorkspaceRebindPending: () => false,
          bridgeAgentTools: () => ({}),
          markWorkspaceMutatedThisTurn: () => undefined,
        },
      } as never);
      const app = new Elysia()
        .onError(({ error, set }) => {
          const operational = error as { statusCode?: number; code?: string; message?: string };
          set.status = operational.statusCode ?? 500;
          return {
            ok: false,
            code: operational.code ?? 'INTERNAL_ERROR',
            error: operational.message ?? String(error),
          };
        })
        .use(mcpBridgeRoutes);
      const signedPost = async (path: string, grantPath: string, body: Record<string, unknown>) =>
        app.handle(
          new Request(`http://localhost${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...signedBridgeHeadersFromFile(grantPath, 'mcp', 'POST', path, body),
            },
            body: JSON.stringify(body),
          }),
        );

      for (const [index, auxiliaryId] of auxiliaryIds.entries()) {
        const grant = leases[index]!.grant(['mcp:catalog', 'mcp:execute']);
        const catalogBody = {
          sessionId: auxiliaryId,
          role: 'manager',
          target: { kind: 'local', backendId: 'local' },
        };
        const catalogResponse = await signedPost(
          '/api/v1/mcp-bridge/catalog',
          grant.path,
          catalogBody,
        );
        expect(catalogResponse.status).toBe(200);
        expect(await catalogResponse.json()).toEqual({ ok: true, tools: [] });

        const executeResponse = await signedPost('/api/v1/mcp-bridge/execute', grant.path, {
          ...catalogBody,
          toolName: 'read_file',
          input: { path: 'README.md' },
        });
        expect(executeResponse.status).toBe(403);
        expect(await executeResponse.json()).toMatchObject({
          ok: false,
          code: 'ACCESS_DENIED',
          error: 'Auxiliary provider calls do not have access to Kory tools',
        });
      }
      expect(executed).toBe(false);
    } finally {
      for (const lease of leases) lease.cleanup();
    }
  });
});

test('concurrent CLI workers in one chat receive their own inbox, model and account', async () => {
  const sessionId = 'signed-inbox-test';
  const workers = ['alpha', 'beta'];
  const app = new Elysia().use(mcpBridgeRoutes);
  const root = tmpdir();
  setContext({
    tools: {
      isAllowedForRole: (name: string, role: string) =>
        name === 'list_agent_messages' && role === 'worker',
      execute: async (ctx: import('../../tools/registry').ToolContext) => {
        await Promise.resolve();
        return {
          output: JSON.stringify([
            ctx.agentId,
            ctx.activeProvider,
            ctx.activeModel,
            ctx.activeAccountId,
          ]),
          isError: false,
          durationMs: 1,
        };
      },
    },
    sessions: { getActive: async () => ({ id: sessionId, workingDirectory: root }) },
    goals: { list: async () => [] },
    kory: {
      hasActiveSessionExecution: () => true,
      resolveSessionWorkingDirectoryPublic: async () => root,
      isWorkspaceRebindPending: () => false,
    },
  } as never);
  await Promise.all(
    workers.map(async (name, i) => {
      const lease = createKoryBridgeGrantLease(sessionId, 'worker');
      let dispatched = 0;
      const turn = {
        sessionId,
        role: 'worker',
        agentId: name,
        onToolDispatch: () => {
          dispatched++;
        },
        provider: i ? 'devin' : 'claude',
        model: 'model-' + name,
        accountId: 'account-' + name,
      };
      try {
        const create = async function* () {
          await Promise.resolve();
          yield lease.grant(['mcp:execute']);
        };
        for await (const grant of withBridgeWorkspace(root, create(), turn)) {
          const path = '/api/v1/mcp-bridge/execute';
          const body = {
            sessionId,
            role: 'worker',
            toolName: 'list_agent_messages',
            input: { agentId: 'another', activeAccountId: 'other' },
            target: { kind: 'local', backendId: 'local' },
          };
          const result = await app.handle(
            new Request('http://localhost' + path, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...signedBridgeHeadersFromFile(grant.path, 'mcp', 'POST', path, body),
              },
              body: JSON.stringify(body),
            }),
          );
          expect(result.status).toBe(200);
          expect(dispatched).toBe(1);
          expect(JSON.parse((await result.json()).output)).toEqual([
            name,
            turn.provider,
            turn.model,
            turn.accountId,
          ]);
        }
      } finally {
        lease.cleanup();
      }
    }),
  );
});

test('a signed active CLI gets only its own queued notice alongside the unchanged tool result', async () => {
  const { SessionStore } = await import('../../stores/session-store');
  const { configureAgentMail, resetAgentMail, sendProjectNotice } =
    await import('../../kory/services/agent-mail-service');
  const sessions = new SessionStore();
  const root = tmpdir();
  const source = await sessions.create('local-user', 'Source', undefined, root);
  const { id: sessionId } = await sessions.create('local-user', 'Target', undefined, root);
  const kory = {
    hasActiveSessionExecution: () => true,
    isSessionRunning: () => true,
    resolveSessionWorkingDirectoryPublic: async () => root,
    isWorkspaceRebindPending: () => false,
    agentControlSnapshots: () => [{ agentId: 'alpha', role: 'worker', name: 'Alpha', busy: true }],
    settingsForSession: () => ({ permissionMode: 'yolo', messagingPermissionsByTier: {} }),
    nudgeProjectAgent: async () => false,
    emitProjectNotification: () => {},
    emitAgentMessageEvent: () => {},
  };
  const output = JSON.stringify({ ok: true });
  setContext({
    tools: {
      isAllowedForRole: () => true,
      execute: async () => ({ output, isError: false, durationMs: 1 }),
    },
    sessions,
    goals: { list: async () => [] },
    kory,
  } as never);
  configureAgentMail({
    sessions,
    kory: kory as unknown as import('../../kory/manager').KoryManager,
  });
  const app = new Elysia().use(mcpBridgeRoutes);
  const path = '/api/v1/mcp-bridge/execute';
  const body = {
    sessionId,
    role: 'worker',
    toolName: 'read_file',
    input: { agentId: 'alpha' },
    target: { kind: 'local', backendId: 'local' },
  };
  async function call(agentId?: string) {
    const lease = createKoryBridgeGrantLease(sessionId, 'worker');
    try {
      const create = async function* () {
        yield lease.grant(['mcp:execute']);
      };
      const turn = { sessionId, role: 'worker', agentId, provider: 'example', model: 'model' };
      for await (const grant of withBridgeWorkspace(root, create(), turn)) {
        const result = await app.handle(
          new Request('http://localhost' + path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...signedBridgeHeadersFromFile(grant.path, 'mcp', 'POST', path, body),
            },
            body: JSON.stringify(body),
          }),
        );
        expect(result.status).toBe(200);
        const data = await result.json();
        expect(data.output).toBe(output);
        expect(data.isError).toBe(false);
        return data.projectNotice;
      }
    } finally {
      lease.cleanup();
    }
  }
  try {
    const [notice] = await sendProjectNotice(
      {
        fromSessionId: source.id,
        fromAgentId: 'kory-manager',
        fromRole: 'manager',
        fromLabel: 'Manager',
        subject: 'Review',
        body: 'The input changed.',
      },
      'invalidation',
      { sessionId, agentId: 'alpha' },
    );
    expect(await call()).toBeUndefined();
    expect(await call('beta')).toBeUndefined();
    expect(await call('alpha')).toContain(notice.id);
    expect(await call('alpha')).toBeUndefined();
  } finally {
    resetAgentMail();
  }
});
