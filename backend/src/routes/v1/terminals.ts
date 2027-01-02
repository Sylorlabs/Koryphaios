// Integrated terminal REST surface. Every route is local-authenticated and names
// its chat with `sessionId`; the lookup runs against that chat's own terminal
// table, so one chat can never read or drive another chat's shell.
// Linked devices never reach these routes (see remote-target REST descriptors).

import { Elysia, t } from 'elysia';
import type { TerminalScope } from '@koryphaios/shared';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import { getContext } from '../../context';
import {
  AuthenticationError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../../errors/types';
import { terminalService, type TerminalTable } from '../../terminal/terminal-service';
import { getRequestProjectRoot } from '../../runtime/request-project';
import { canonicalizePath, findExecutableOnPath, isFullyQualifiedHostPath } from '../../runtime/platform';
import { isAbsolute } from 'node:path';
import { statSync } from 'node:fs';

async function requireTerminalSession(sessionId: string, mode: 'active' | 'any'): Promise<void> {
  const { sessions } = getContext();
  if (await sessions.getActive(sessionId)) return;
  if (mode === 'any' && (await sessions.get(sessionId))) return;
  if (await sessions.get(sessionId)) {
    throw new ConflictError('Recover this archived chat before opening a terminal.');
  }
  throw new NotFoundError('Session', sessionId);
}

/** Read paths never create a chat's runtime; a missing runtime has no terminals. */
function readTable(sessionId: string): TerminalTable {
  return getContext().kory.peekSessionRuntime(sessionId)?.terminals ?? new Map();
}

function resolveHeaderProjectRoot(request: Request): string | null {
  const header = request.headers.get('x-koryphaios-project');
  if (header === null) return null;
  const requested = header.trim();
  if (!isFullyQualifiedHostPath(requested))
    throw new ValidationError('The selected project path must be fully qualified on this machine.');
  // An explicit unavailable drive/mount must not become an empty chat checkout.
  return getRequestProjectRoot(request);
}

async function resolveTerminalCwd(
  sessionId: string,
  scope: TerminalScope,
  request: Request,
): Promise<string> {
  const { kory, sessions } = getContext();
  const session = await sessions.get(sessionId);
  if (scope === 'project') {
    const projectDir = session?.workingDirectory || resolveHeaderProjectRoot(request);
    if (!projectDir) {
      throw new ValidationError('This chat has no project folder to open a project terminal in.');
    }
    return projectDir;
  }
  if (!session?.gitWorkspace && !session?.workingDirectory) {
    const headerProject = resolveHeaderProjectRoot(request);
    if (headerProject) return headerProject;
  }
  return kory.resolveSessionWorkingDirectoryPublic(sessionId);
}

function requireAuth(request: Request): void {
  if (!requireLocalRouteAuth(request)) throw new AuthenticationError('Unauthorized');
}

export const terminalRoutes = new Elysia({ prefix: '/api/terminals' })
  .get(
    '/',
    async ({ request, query }) => {
      requireAuth(request);
      await requireTerminalSession(query.sessionId, 'any');
      return {
        ok: true,
        terminals: terminalService.list(readTable(query.sessionId)),
      };
    },
    {
      query: t.Object({
        sessionId: t.String({ minLength: 1, maxLength: 200 }),
      }),
    },
  )
  .get(
    '/freebuff-readiness',
    async ({ request, query }) => {
      requireAuth(request);
      await requireTerminalSession(query.sessionId, 'active');
      // PATH discovery only: do not find or read a login profile, initialize
      // an isolated runtime, download anything, or claim managed readiness.
      return {
        ok: true,
        mode: 'manual-terminal' as const,
        command: 'freebuff' as const,
        installedOnBackendPath: !!findExecutableOnPath('freebuff'),
        managedAutomationSupported: false as const,
      };
    },
    {
      query: t.Object({
        sessionId: t.String({ minLength: 1, maxLength: 200 }),
      }),
    },
  )
  .post(
    '/',
    async ({ request, body }) => {
      requireAuth(request);
      const sessionId = body.sessionId;
      await requireTerminalSession(sessionId, 'active');
      const scope: TerminalScope =
        body.preset === 'manual-freebuff' ? 'project' : (body.scope ?? 'chat');
      let cwd = await resolveTerminalCwd(sessionId, scope, request);
      if (body.preset === 'manual-freebuff') {
        try {
          if (!isAbsolute(cwd)) throw new Error('Not absolute');
          cwd = canonicalizePath(cwd);
          if (!statSync(cwd).isDirectory()) throw new Error('Not a folder');
        } catch {
          throw new ValidationError(
            'The selected project folder is not available on this machine.',
          );
        }
      }
      const { kory } = getContext();
      const table = kory.sessionRuntimeFor(sessionId).terminals;
      const session = terminalService.create(table, {
        sessionId,
        scope,
        cwd,
        cols: body.cols ?? 80,
        rows: body.rows ?? 24,
        name: body.name,
        ...(body.preset === 'manual-freebuff' ? { preset: 'manual-freebuff' as const } : {}),
      });
      return { ok: true, terminal: session.info() };
    },
    {
      body: t.Object({
        sessionId: t.String({ minLength: 1, maxLength: 200 }),
        scope: t.Optional(t.Union([t.Literal('chat'), t.Literal('project')])),
        cols: t.Optional(t.Number()),
        rows: t.Optional(t.Number()),
        name: t.Optional(t.String({ maxLength: 60 })),
        preset: t.Optional(t.Literal('manual-freebuff')),
      }),
    },
  )
  .get(
    '/:id',
    async ({ request, params: { id }, query }) => {
      requireAuth(request);
      await requireTerminalSession(query.sessionId, 'any');
      return {
        ok: true,
        terminal: terminalService.get(readTable(query.sessionId), id).info(),
      };
    },
    {
      query: t.Object({
        sessionId: t.String({ minLength: 1, maxLength: 200 }),
      }),
    },
  )
  .get(
    '/:id/scrollback',
    async ({ request, params: { id }, query }) => {
      requireAuth(request);
      await requireTerminalSession(query.sessionId, 'any');
      return {
        ok: true,
        scrollback: terminalService.scrollback(readTable(query.sessionId), id),
      };
    },
    {
      query: t.Object({
        sessionId: t.String({ minLength: 1, maxLength: 200 }),
      }),
    },
  )
  .post(
    '/:id/input',
    async ({ request, params: { id }, body }) => {
      requireAuth(request);
      await requireTerminalSession(body.sessionId, 'active');
      const table = readTable(body.sessionId);
      if (!table.has(id)) throw new NotFoundError('Terminal', id);
      terminalService.write(table, id, body.data);
      return { ok: true };
    },
    {
      body: t.Object({
        sessionId: t.String({ minLength: 1, maxLength: 200 }),
        data: t.String({ minLength: 1, maxLength: 16_384 }),
      }),
    },
  )
  .post(
    '/:id/resize',
    async ({ request, params: { id }, body }) => {
      requireAuth(request);
      await requireTerminalSession(body.sessionId, 'active');
      const table = readTable(body.sessionId);
      if (!table.has(id)) throw new NotFoundError('Terminal', id);
      terminalService.resize(table, id, body.cols, body.rows);
      return { ok: true };
    },
    {
      body: t.Object({
        sessionId: t.String({ minLength: 1, maxLength: 200 }),
        cols: t.Number(),
        rows: t.Number(),
      }),
    },
  )
  .delete(
    '/:id',
    async ({ request, params: { id }, query }) => {
      requireAuth(request);
      await requireTerminalSession(query.sessionId, 'any');
      const table = readTable(query.sessionId);
      if (!table.has(id)) throw new NotFoundError('Terminal', id);
      terminalService.remove(table, id);
      return { ok: true };
    },
    {
      query: t.Object({
        sessionId: t.String({ minLength: 1, maxLength: 200 }),
      }),
    },
  );
