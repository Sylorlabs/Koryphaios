import { describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { setContext } from '../../context';
import { ToolRegistry } from '../../tools/registry';
import { mcpBridgeRoutes } from './mcp-bridge';
import { toolApprovalQueue } from '../../tools/approval-queue';

function app() {
  return new Elysia()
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
}

describe('MCP bridge provider permission enforcement', () => {
  test.each([
    { mode: 'yolo', explicitAsk: false, prompts: 0, ran: true },
    { mode: 'yolo', explicitAsk: true, prompts: 1, ran: true },
    { mode: 'guarded', explicitAsk: false, prompts: 1, ran: true },
  ] as const)(
    'worker bridge execution follows $mode Kory policy (explicit Ask=$explicitAsk)',
    async (scenario) => {
      const projectRoot = mkdtempSync(join(tmpdir(), 'kory-mcp-permissions-'));
      const sessionId = `mcp-permissions-${scenario.mode}-${scenario.explicitAsk}`;
      writeFileSync(
        join(projectRoot, 'koryphaios.json'),
        JSON.stringify({
          agentSettings: {
            permissionMode: scenario.mode,
            subAgentApproval: 'manager',
            toolPermissionsByTier: {
              yolo: { allow: [], block: [], ask: scenario.explicitAsk ? ['delete_file'] : [] },
            },
          },
        }),
      );
      const registry = new ToolRegistry();
      let ran = 0;
      registry.register({
        name: 'delete_file',
        description: 'permission fixture',
        inputSchema: {},
        run: async (_ctx, call) => {
          ran++;
          return {
            callId: call.id,
            name: call.name,
            output: 'ran',
            isError: false,
            durationMs: 0,
          };
        },
      });
      let prompts = 0;
      try {
        setContext({
          tools: registry,
          sessions: {
            get: async (id: string) =>
              id === sessionId ? { id, workingDirectory: projectRoot } : undefined,
            getActive: async (id: string) =>
              id === sessionId ? { id, workingDirectory: projectRoot } : undefined,
          },
          goals: { list: async () => [] },
          kory: {
            resolveSessionWorkingDirectoryPublic: async () => projectRoot,
            requestToolApproval: async () => {
              throw new Error(
                'worker bridge approvals must use the independent tool approval queue',
              );
            },
            hasActiveSessionExecution: () => true,
            tryAcquireSessionMutationBarrier: () => null,
            isWorkspaceRebindPending: () => false,
            markWorkspaceMutatedThisTurn: () => undefined,
            recordChange: () => undefined,
          },
        } as never);

        const authorization = buildLocalBearerToken(
          localAuth.createSession([`mcp:${sessionId}:worker`]),
        );
        const responsePromise = app().handle(
          new Request('http://localhost/api/v1/mcp-bridge/execute', {
            method: 'POST',
            headers: { authorization, 'content-type': 'application/json' },
            body: JSON.stringify({
              sessionId,
              role: 'worker',
              toolName: 'delete_file',
              input: { path: 'artifact.txt' },
            }),
          }),
        );
        if (scenario.prompts > 0) {
          let request = toolApprovalQueue.list(sessionId)[0];
          for (let attempt = 0; !request && attempt < 100; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            request = toolApprovalQueue.list(sessionId)[0];
          }
          expect(request).toBeDefined();
          prompts++;
          expect(toolApprovalQueue.respond(sessionId, request!.id, 'Allow once')).toBe(true);
        }
        const response = await responsePromise;
        const body = (await response.json()) as Record<string, unknown>;
        expect(response.status).toBe(200);
        expect(body).toMatchObject({ ok: true, isError: false, output: 'ran' });
        expect(prompts).toBe(scenario.prompts);
        expect(ran).toBe(scenario.ran ? 1 : 0);
      } finally {
        toolApprovalQueue.cancelSession(sessionId);
        rmSync(projectRoot, { recursive: true, force: true });
      }
    },
  );
});
