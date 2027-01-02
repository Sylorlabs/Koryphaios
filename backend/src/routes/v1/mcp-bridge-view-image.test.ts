import { describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { localAuth } from '../../auth/local-auth';
import { initTools } from '../../bootstrap';
import { setContext } from '../../context';
import { createCliAttachmentScope } from '../../providers/cli-attachments';
import type { ToolCallInput, ToolContext } from '../../tools/registry';
import { mcpBridgeRoutes } from './mcp-bridge';

/**
 * A CLI harness (Devin, Claude Code, Antigravity, …) cannot hand pixels to its
 * own file tools: the managed config denies `read`, and the prompt only names
 * `kory__view_image` with a path staged under the backend's PRIVATE artifact
 * root — outside the chat workspace. That call therefore has to be allowed to
 * read the host's private CLI root, or every attachment the harness is told to
 * look at comes back "Access denied: ... outside the working directory".
 */
describe('MCP bridge /execute lets kory__view_image read a staged CLI attachment', () => {
  const sessionId = 'mcp-view-image-session';
  const authorization = buildLocalBearerToken(
    localAuth.createSession([`mcp:${sessionId}:manager`]),
  );
  const workspace = mkdtempSync(join(tmpdir(), 'kory-bridge-image-'));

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

  const execute = (toolName: string, input: Record<string, unknown>) =>
    app.handle(
      new Request('http://localhost/api/v1/mcp-bridge/execute', {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, toolName, input, role: 'manager' }),
      }),
    );

  setContext({
    tools: {
      getToolDefsForRole: async () => [],
      isAllowedForRole: async () => true,
      execute: async (ctx: ToolContext, call: ToolCallInput) => {
        const registry = await initTools({} as never);
        return registry.execute(ctx, call);
      },
    },
    sessions: {
      get: async (id: string) =>
        id === sessionId ? { id, workingDirectory: workspace } : undefined,
      getActive: async (id: string) =>
        id === sessionId ? { id, workingDirectory: workspace } : undefined,
    },
    goals: { list: async () => [] },
    kory: {
      resolveSessionWorkingDirectoryPublic: async () => workspace,
      requestToolApproval: async () => 'Allow',
      hasActiveSessionExecution: () => true,
      tryAcquireSessionMutationBarrier: () => null,
      isWorkspaceRebindPending: () => false,
      bridgeAgentTools: () => ({}),
      markWorkspaceMutatedThisTurn: () => undefined,
    },
  } as never);

  test('a staged attachment outside the workspace is readable through the bridge', async () => {
    // A real per-session scope: it registers each staged run directory as this
    // session's private read root, which is exactly the grant the bridge reads.
    const scope = createCliAttachmentScope(sessionId);
    // Real PNG signature: the tool only cares about extension and size, but a
    // genuine header keeps the fixture honest.
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(64, 7),
    ]).toString('base64');
    const path = scope.materializeImage(png, 'image/png');
    expect(path).toBeTruthy();
    // Staged under the private artifact root, NOT under the chat workspace.
    expect(path!.startsWith(workspace)).toBe(false);

    const response = await execute('kory__view_image', { path });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      isError: boolean;
      output: string;
      images?: Array<{ mimeType?: string }>;
    };
    expect(body.isError).toBe(false);
    expect(JSON.parse(String(body.output)).path).toBe(path!);
    // Bridge CLIs only see the tool result, so the bytes must ride on it.
    expect(body.images?.length).toBe(1);

    scope.cleanup();
    rmSync(workspace, { recursive: true, force: true });
  });
});
