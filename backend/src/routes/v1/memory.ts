import { Elysia, t } from 'elysia';
import { resolveMemoryNotice } from '../../memory/user-memory';
import { getInstalledContext } from '../../runtime/context-access';
import { validateSessionId } from '../../security';
import { checklistContext } from '../../runtime/checklist-scope';
import { sessionSettingsRoot } from '../../kory/session-workspace';
import { realpathSync } from 'node:fs';
import {
  readUniversalMemory,
  writeUniversalMemory,
  readUniversalRules,
  writeUniversalRules,
  initializeUniversalRules,
  readUniversalPreferences,
  writeUniversalPreferences,
  initializeUniversalPreferences,
  readProjectMemory,
  writeProjectMemory,
  readSessionMemory,
  writeSessionMemory,
  deleteSessionMemory,
  readRules,
  writeRules,
  loadMemorySettings,
  saveMemorySettings,
  assembleMemoryContext,
  formatMemoryForContext,
  getMemoryStats,
  initializeUniversalMemory,
  initializeProjectMemory,
  initializeSessionMemory,
  initializeRules,
  DEFAULT_MEMORY_SETTINGS,
  getMemoryScope,
  getWorkspaceMemoryScope,
  readWorkspaceMemory,
  listWorkspaceMemoryDocuments,
  readWorkspaceMemoryDocument,
  writeWorkspaceMemory,
  initializeWorkspaceMemory,
  readScopedWorkflowPreferences,
  writeScopedWorkflowPreferences,
  initializeScopedWorkflowPreferences,
  listProjectMemoryDocuments,
  listUniversalMemoryDocuments,
  createProjectMemoryDocument,
  createUniversalMemoryDocument,
  readProjectMemoryDocument,
  readUniversalMemoryDocument,
  writeProjectMemoryDocument,
  writeUniversalMemoryDocument,
  deleteProjectMemoryDocument,
  deleteUniversalMemoryDocument,
  normalizeMemorySettings,
} from '../../memory/unified-memory';
import {
  externalMemoryAdd,
  externalMemoryForget,
  externalMemorySearch,
  externalMemoryStatus,
} from '../../memory/external-memory';
import { getRequestProjectRoot } from '../../runtime/request-project';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import { AuthenticationError, ValidationError, InternalError } from '../../errors/types';
import type { MemorySettings } from '../../memory/unified-memory';

function publicFile<T extends { path: string }>(file: T, logicalPath: string): T {
  return { ...file, path: logicalPath };
}

function publicDocument<T extends { name: string; path: string; kind: 'memory' | 'rules' }>(
  document: T,
): T {
  return publicFile(document, `${document.kind}/${document.name}`);
}

async function sessionMemoryOwner(request: Request, id: string): Promise<string> {
  if (!validateSessionId(id)) throw new ValidationError('Invalid session ID');
  const context = await checklistContext(id);
  const selected = realpathSync(sessionSettingsRoot(getRequestProjectRoot(request)));
  if (!context.projectPath || context.projectPath !== selected) {
    throw new ValidationError('Session memory does not belong to the selected project.');
  }
  return selected;
}
const editableScopeBody = t.Object({
  content: t.String(),
  expectedRevision: t.Union([t.String(), t.Null()]),
});
function assertWorkspaceOwner(request: Request, root: string) {
  if (
    getWorkspaceMemoryScope(root)?.owner !== request.headers.get('x-koryphaios-workspace-owner')
  ) {
    throw new ValidationError('Workspace ownership changed; reload the memory editor.');
  }
}
export const memoryRoutes = new Elysia({ prefix: '/api/memory' })
  .post(
    '/notice',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const sessionId = request.headers.get('x-koryphaios-session');
      if (!sessionId || !(await getInstalledContext().sessions.get(sessionId))) {
        throw new ValidationError('The originating chat is unavailable.');
      }
      return { ok: true, data: resolveMemoryNotice(sessionId, body.id, body.action) };
    },
    {
      body: t.Object({
        id: t.String({ minLength: 36, maxLength: 36 }),
        action: t.Union([t.Literal('save'), t.Literal('undo'), t.Literal('replace')]),
      }),
    },
  )
  .get('/documents', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return {
      ok: true,
      data: listProjectMemoryDocuments(getRequestProjectRoot(request)).map(publicDocument),
    };
  })
  .post(
    '/documents',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      return {
        ok: true,
        data: publicDocument(
          createProjectMemoryDocument(getRequestProjectRoot(request), body.name, body.kind),
        ),
      };
    },
    {
      body: t.Object({
        name: t.String(),
        kind: t.Union([t.Literal('memory'), t.Literal('rules')]),
      }),
    },
  )
  .get('/documents/:kind/:name', async ({ request, params, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const kind = params.kind === 'memory' || params.kind === 'rules' ? params.kind : null;
    if (!kind) throw new ValidationError('Invalid document kind');
    return {
      ok: true,
      data: publicFile(
        readProjectMemoryDocument(getRequestProjectRoot(request), params.name, kind),
        `${kind}/${params.name}`,
      ),
    };
  })
  .put(
    '/documents/:kind/:name',
    async ({ request, params, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      if (body.expectedRevision === undefined) {
        throw new ValidationError('expectedRevision is required for Memory document updates');
      }
      const kind = params.kind === 'memory' || params.kind === 'rules' ? params.kind : null;
      if (!kind) throw new ValidationError('Invalid document kind');
      return {
        ok: true,
        data: publicFile(
          writeProjectMemoryDocument(
            getRequestProjectRoot(request),
            params.name,
            kind,
            body.content,
            body.expectedRevision,
          ),
          `${kind}/${params.name}`,
        ),
      };
    },
    {
      body: t.Object({
        content: t.String(),
        expectedRevision: t.Optional(t.Union([t.String(), t.Null()])),
      }),
    },
  )
  .delete('/documents/:kind/:name', async ({ request, params, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const kind = params.kind === 'memory' || params.kind === 'rules' ? params.kind : null;
    if (!kind) throw new ValidationError('Invalid document kind');
    const deleted = deleteProjectMemoryDocument(getRequestProjectRoot(request), params.name, kind);
    return { ok: true, data: { deleted } };
  })
  // Universal Documents
  .get('/universal/documents', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return {
      ok: true,
      data: listUniversalMemoryDocuments().map(publicDocument),
    };
  })
  .post(
    '/universal/documents',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      return {
        ok: true,
        data: publicDocument(createUniversalMemoryDocument(body.name, body.kind)),
      };
    },
    {
      body: t.Object({
        name: t.String(),
        kind: t.Union([t.Literal('memory'), t.Literal('rules')]),
      }),
    },
  )
  .get('/universal/documents/:kind/:name', async ({ request, params, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const kind = params.kind === 'memory' || params.kind === 'rules' ? params.kind : null;
    if (!kind) throw new ValidationError('Invalid document kind');
    return {
      ok: true,
      data: publicFile(
        readUniversalMemoryDocument(params.name, kind),
        `universal/${kind}/${params.name}`,
      ),
    };
  })
  .put(
    '/universal/documents/:kind/:name',
    async ({ request, params, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      if (body.expectedRevision === undefined) {
        throw new ValidationError('expectedRevision is required for Memory document updates');
      }
      const kind = params.kind === 'memory' || params.kind === 'rules' ? params.kind : null;
      if (!kind) throw new ValidationError('Invalid document kind');
      return {
        ok: true,
        data: publicFile(
          writeUniversalMemoryDocument(
            params.name,
            kind,
            body.content,
            getRequestProjectRoot(request),
            body.expectedRevision,
          ),
          `universal/${kind}/${params.name}`,
        ),
      };
    },
    {
      body: t.Object({
        content: t.String(),
        expectedRevision: t.Optional(t.Union([t.String(), t.Null()])),
      }),
    },
  )
  .delete('/universal/documents/:kind/:name', async ({ request, params, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const kind = params.kind === 'memory' || params.kind === 'rules' ? params.kind : null;
    if (!kind) throw new ValidationError('Invalid document kind');
    const deleted = deleteUniversalMemoryDocument(params.name, kind);
    return { ok: true, data: { deleted } };
  })
  // Universal Memory
  .get('/universal', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return { ok: true, data: publicFile(readUniversalMemory(), 'universal') };
  })
  .put(
    '/universal',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      if (body.expectedRevision === undefined) {
        throw new ValidationError('expectedRevision is required for Memory document updates');
      }
      const root = getRequestProjectRoot(request);
      const memory = writeUniversalMemory(body.content, root, body.expectedRevision);
      return { ok: true, data: publicFile(memory, 'universal') };
    },
    {
      body: t.Object({
        content: t.String(),
        expectedRevision: t.Optional(t.Union([t.String(), t.Null()])),
      }),
    },
  )
  .post('/universal/init', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return {
      ok: true,
      data: publicFile(initializeUniversalMemory(getRequestProjectRoot(request)), 'universal'),
    };
  })

  // Universal Rules
  .get('/universal-rules', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return { ok: true, data: publicFile(readUniversalRules(), 'universal-rules') };
  })
  .put(
    '/universal-rules',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      if (body.expectedRevision === undefined) {
        throw new ValidationError('expectedRevision is required for Memory document updates');
      }
      const rules = writeUniversalRules(
        body.content,
        getRequestProjectRoot(request),
        body.expectedRevision,
      );
      return { ok: true, data: publicFile(rules, 'universal-rules') };
    },
    {
      body: t.Object({
        content: t.String(),
        expectedRevision: t.Optional(t.Union([t.String(), t.Null()])),
      }),
    },
  )
  .post('/universal-rules/init', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return {
      ok: true,
      data: publicFile(initializeUniversalRules(getRequestProjectRoot(request)), 'universal-rules'),
    };
  })

  // Universal User Preferences
  .get('/universal-preferences', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return { ok: true, data: publicFile(readUniversalPreferences(), 'universal-preferences') };
  })
  .put(
    '/universal-preferences',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      if (body.expectedRevision === undefined) {
        throw new ValidationError('expectedRevision is required for Memory document updates');
      }
      const prefs = writeUniversalPreferences(
        body.content,
        getRequestProjectRoot(request),
        body.expectedRevision,
      );
      return { ok: true, data: publicFile(prefs, 'universal-preferences') };
    },
    {
      body: t.Object({
        content: t.String(),
        expectedRevision: t.Optional(t.Union([t.String(), t.Null()])),
      }),
    },
  )
  .post('/universal-preferences/init', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return {
      ok: true,
      data: publicFile(
        initializeUniversalPreferences(getRequestProjectRoot(request)),
        'universal-preferences',
      ),
    };
  })

  // Project Memory
  .get('/project', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const root = getRequestProjectRoot(request);
    return {
      ok: true,
      data: publicFile(readProjectMemory(root), 'project'),
      scope: getMemoryScope(root),
      workspaceScope: getWorkspaceMemoryScope(root),
    };
  })
  .put(
    '/project',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      if (body.expectedRevision === undefined) {
        throw new ValidationError('expectedRevision is required for Memory document updates');
      }
      const memory = writeProjectMemory(
        getRequestProjectRoot(request),
        body.content,
        body.expectedRevision,
      );
      return { ok: true, data: publicFile(memory, 'project') };
    },
    {
      body: t.Object({
        content: t.String(),
        expectedRevision: t.Optional(t.Union([t.String(), t.Null()])),
      }),
    },
  )
  .post('/project/init', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return {
      ok: true,
      data: publicFile(initializeProjectMemory(getRequestProjectRoot(request)), 'project'),
    };
  })

  // Explicit workspace and workflow preference tiers. No implicit fallback
  // to universal or project memory when a workspace isn't registered.
  .get('/workspace', ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const root = getRequestProjectRoot(request);
    const file = readWorkspaceMemory(root);
    return {
      ok: true,
      data: file ? publicFile(file, 'workspace') : null,
      scope: getWorkspaceMemoryScope(root),
      inheritedDocuments: listWorkspaceMemoryDocuments(root)
        .filter((d) => d.name.toLowerCase() !== 'project.md')
        .map((d) => d.name),
    };
  })
  .get('/workspace/documents/:name', ({ request, params, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const root = getRequestProjectRoot(request);
    assertWorkspaceOwner(request, root);
    return {
      ok: true,
      data: publicFile(
        readWorkspaceMemoryDocument(root, params.name),
        'workspace/memory/' + params.name,
      ),
    };
  })
  .put(
    '/workspace',
    ({ request, set, body }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const root = getRequestProjectRoot(request);
      assertWorkspaceOwner(request, root);
      return {
        ok: true,
        data: publicFile(
          writeWorkspaceMemory(root, body.content, body.expectedRevision),
          'workspace',
        ),
      };
    },
    { body: editableScopeBody },
  )
  .post('/workspace/init', ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const root = getRequestProjectRoot(request);
    assertWorkspaceOwner(request, root);
    return { ok: true, data: publicFile(initializeWorkspaceMemory(root), 'workspace') };
  })
  .get(
    '/workflow-preferences/:scope',
    ({ request, set, params }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const root = getRequestProjectRoot(request);
      const file = readScopedWorkflowPreferences(root, params.scope);
      return {
        ok: true,
        data: file ? publicFile(file, params.scope + '-preferences') : null,
        scope: params.scope === 'workspace' ? getWorkspaceMemoryScope(root) : null,
      };
    },
    { params: t.Object({ scope: t.Union([t.Literal('project'), t.Literal('workspace')]) }) },
  )
  .put(
    '/workflow-preferences/:scope',
    ({ request, set, params, body }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const root = getRequestProjectRoot(request);
      if (params.scope === 'workspace') assertWorkspaceOwner(request, root);
      return {
        ok: true,
        data: publicFile(
          writeScopedWorkflowPreferences(root, params.scope, body.content, body.expectedRevision),
          params.scope + '-preferences',
        ),
      };
    },
    {
      params: t.Object({ scope: t.Union([t.Literal('project'), t.Literal('workspace')]) }),
      body: editableScopeBody,
    },
  )
  .post(
    '/workflow-preferences/:scope/init',
    ({ request, set, params }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const root = getRequestProjectRoot(request);
      if (params.scope === 'workspace') assertWorkspaceOwner(request, root);
      return {
        ok: true,
        data: publicFile(
          initializeScopedWorkflowPreferences(root, params.scope),
          params.scope + '-preferences',
        ),
      };
    },
    { params: t.Object({ scope: t.Union([t.Literal('project'), t.Literal('workspace')]) }) },
  )

  // Session Memory
  .get('/sessions/:id', async ({ request, params: { id }, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const validatedId = validateSessionId(id);
    if (!validatedId) throw new ValidationError('Invalid session ID');
    return {
      ok: true,
      data: publicFile(
        readSessionMemory(await sessionMemoryOwner(request, validatedId), validatedId),
        `session/${validatedId}`,
      ),
    };
  })
  .put(
    '/sessions/:id',
    async ({ request, params: { id }, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      if (body.expectedRevision === undefined) {
        throw new ValidationError('expectedRevision is required for Memory document updates');
      }
      const validatedId = validateSessionId(id);
      if (!validatedId) throw new ValidationError('Invalid session ID');
      const memory = writeSessionMemory(
        await sessionMemoryOwner(request, validatedId),
        validatedId,
        body.content,
        body.expectedRevision,
      );
      return { ok: true, data: publicFile(memory, `session/${validatedId}`) };
    },
    {
      body: t.Object({
        content: t.String(),
        expectedRevision: t.Optional(t.Union([t.String(), t.Null()])),
      }),
    },
  )
  .post('/sessions/:id/init', async ({ request, params: { id }, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const validatedId = validateSessionId(id);
    if (!validatedId) throw new ValidationError('Invalid session ID');
    return {
      ok: true,
      data: publicFile(
        initializeSessionMemory(await sessionMemoryOwner(request, validatedId), validatedId),
        `session/${validatedId}`,
      ),
    };
  })
  .delete('/sessions/:id', async ({ request, params: { id }, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const validatedId = validateSessionId(id);
    if (!validatedId) throw new ValidationError('Invalid session ID');
    const success = deleteSessionMemory(
      await sessionMemoryOwner(request, validatedId),
      validatedId,
    );
    if (!success) throw new InternalError('Failed to delete session memory');
    return { ok: true };
  })

  // Rules
  .get('/rules', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return { ok: true, data: publicFile(readRules(getRequestProjectRoot(request)), 'rules') };
  })
  .put(
    '/rules',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      if (body.expectedRevision === undefined) {
        throw new ValidationError('expectedRevision is required for Memory document updates');
      }
      const rules = writeRules(getRequestProjectRoot(request), body.content, body.expectedRevision);
      return { ok: true, data: publicFile(rules, 'rules') };
    },
    {
      body: t.Object({
        content: t.String(),
        expectedRevision: t.Optional(t.Union([t.String(), t.Null()])),
      }),
    },
  )
  .post('/rules/init', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return {
      ok: true,
      data: publicFile(initializeRules(getRequestProjectRoot(request)), 'rules'),
    };
  })

  // Settings
  .get('/settings', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return { ok: true, data: loadMemorySettings(getRequestProjectRoot(request)) };
  })
  .put(
    '/settings',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const root = getRequestProjectRoot(request);
      const currentSettings = loadMemorySettings(root);
      const newSettings = normalizeMemorySettings({
        ...currentSettings,
        ...(body as Partial<MemorySettings>),
      });
      saveMemorySettings(root, newSettings);
      return { ok: true, data: newSettings };
    },
    {
      body: t.Object({
        universalMemoryEnabled: t.Optional(t.Boolean()),
        projectMemoryEnabled: t.Optional(t.Boolean()),
        workspaceMemoryEnabled: t.Optional(t.Boolean()),
        sessionMemoryEnabled: t.Optional(t.Boolean()),
        agentMemoryEnabled: t.Optional(t.Boolean()),
        learnFromChats: t.Optional(t.Boolean()),
        rulesEnabled: t.Optional(t.Boolean()),
        autoIncludeInContext: t.Optional(t.Boolean()),
        maxContextTokens: t.Optional(t.Number()),
        maxContextTokensEnabled: t.Optional(t.Boolean()),
        autosaveEnabled: t.Optional(t.Boolean()),
        autosaveDelayMs: t.Optional(t.Number()),
        documentSizeLimitEnabled: t.Optional(t.Boolean()),
        maxDocumentBytes: t.Optional(t.Number()),
        externalMemoryEnabled: t.Optional(t.Boolean()),
        externalMemoryProvider: t.Optional(t.String({ maxLength: 64 })),
        externalMemoryScope: t.Optional(t.String({ maxLength: 200 })),
        externalMemoryInContext: t.Optional(t.Boolean()),
      }),
    },
  )
  .post('/settings/reset', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    saveMemorySettings(getRequestProjectRoot(request), DEFAULT_MEMORY_SETTINGS);
    return { ok: true, data: DEFAULT_MEMORY_SETTINGS };
  })

  // Semantic recall status: whether a local embedding server is detected and
  // which mode the project is configured for. Detection is read-only and
  // on-machine; the UI uses this to offer one-click local semantic recall.
  .get('/semantic-status', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const { detectLocalEmbeddings } = await import('../../memory/semantic-embeddings');
    const settings = loadMemorySettings(getRequestProjectRoot(request));
    const local = await detectLocalEmbeddings();
    return {
      ok: true,
      data: {
        mode: settings.semanticMemoryMode,
        local,
        custom: {
          endpoint: settings.semanticMemoryEndpoint,
          model: settings.semanticMemoryModel,
          hasKey: Boolean(process.env.KORY_EMBEDDING_API_KEY),
        },
      },
    };
  })

  // External long-term memory (Mem0 / Letta). Local memory files remain the
  // source of truth; these mirror and recall through an optional provider.
  .get('/external/providers', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const settings = loadMemorySettings(getRequestProjectRoot(request));
    return { ok: true, data: externalMemoryStatus(settings) };
  })
  .post(
    '/external/memories',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const settings = loadMemorySettings(getRequestProjectRoot(request));
      const records = await externalMemoryAdd(settings, body);
      return { ok: true, data: records };
    },
    {
      body: t.Object({
        text: t.String({ minLength: 1, maxLength: 8000 }),
        provider: t.Optional(t.String({ maxLength: 64 })),
        scope: t.Optional(t.String({ maxLength: 200 })),
      }),
    },
  )
  .post(
    '/external/search',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const settings = loadMemorySettings(getRequestProjectRoot(request));
      const records = await externalMemorySearch(settings, body);
      return { ok: true, data: records };
    },
    {
      body: t.Object({
        query: t.String({ minLength: 1, maxLength: 8000 }),
        provider: t.Optional(t.String({ maxLength: 64 })),
        scope: t.Optional(t.String({ maxLength: 200 })),
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 100 })),
      }),
    },
  )
  .post(
    '/external/forget',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const settings = loadMemorySettings(getRequestProjectRoot(request));
      const removed = await externalMemoryForget(settings, body);
      return { ok: true, data: { removed } };
    },
    {
      body: t.Object({
        ids: t.Array(t.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 100 }),
        provider: t.Optional(t.String({ maxLength: 64 })),
      }),
    },
  )

  // Context & Stats
  .get(
    '/context',
    async ({ request, query, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const context = assembleMemoryContext(
        query.sessionId
          ? await sessionMemoryOwner(request, query.sessionId)
          : getRequestProjectRoot(request),
        query.sessionId ?? null,
      );
      const formatted = formatMemoryForContext(context);
      const publicContext = {
        ...context,
        universal: context.universal ? publicFile(context.universal, 'universal') : null,
        universalRules: context.universalRules
          ? publicFile(context.universalRules, 'universal-rules')
          : null,
        universalPreferences: context.universalPreferences
          ? publicFile(context.universalPreferences, 'universal-preferences')
          : null,
        project: context.project ? publicFile(context.project, 'project') : null,
        workspace: context.workspace ? publicFile(context.workspace, 'workspace') : null,
        extraWorkspaceMemory: (context.extraWorkspaceMemory ?? []).map((entry) => ({
          name: entry.name,
          file: publicFile(entry.file, `workspace/memory/${entry.name}`),
        })),
        session: context.session
          ? publicFile(context.session, `session/${query.sessionId ?? 'current'}`)
          : null,
        rules: context.rules ? publicFile(context.rules, 'rules') : null,
        extraUniversalMemory: (context.extraUniversalMemory ?? []).map((entry) => ({
          name: entry.name,
          file: publicFile(entry.file, `universal/memory/${entry.name}`),
        })),
        extraUniversalRules: (context.extraUniversalRules ?? []).map((entry) => ({
          name: entry.name,
          file: publicFile(entry.file, `universal/rules/${entry.name}`),
        })),
        extraProjectMemory: (context.extraProjectMemory ?? []).map((entry) => ({
          name: entry.name,
          file: publicFile(entry.file, `memory/${entry.name}`),
        })),
        extraProjectRules: (context.extraProjectRules ?? []).map((entry) => ({
          name: entry.name,
          file: publicFile(entry.file, `rules/${entry.name}`),
        })),
      };
      return {
        ok: true,
        data: {
          context: publicContext,
          formatted,
          tokenEstimate: Math.ceil(formatted.length / 4),
        },
      };
    },
    {
      query: t.Object({
        sessionId: t.Optional(t.String()),
      }),
    },
  )
  .get(
    '/stats',
    async ({ request, query, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const stats = getMemoryStats(
        query.sessionId
          ? await sessionMemoryOwner(request, query.sessionId)
          : getRequestProjectRoot(request),
        query.sessionId ?? undefined,
      );
      return {
        ok: true,
        data: {
          ...stats,
          files: {
            universal: publicFile(stats.files.universal, 'universal'),
            universalRules: publicFile(stats.files.universalRules, 'universal-rules'),
            universalPreferences: publicFile(
              stats.files.universalPreferences,
              'universal-preferences',
            ),
            project: publicFile(stats.files.project, 'project'),
            workspace: stats.files.workspace
              ? publicFile(stats.files.workspace, 'workspace')
              : null,
            session: stats.files.session
              ? publicFile(stats.files.session, `session/${query.sessionId ?? 'current'}`)
              : null,
            rules: publicFile(stats.files.rules, 'rules'),
          },
          paths: {
            universal: 'universal',
            project: 'project',
            workspace: stats.files.workspace ? 'workspace' : null,
            session: query.sessionId ? `session/${query.sessionId}` : null,
            rules: 'rules',
            settings: 'settings',
          },
        },
      };
    },
    {
      query: t.Object({
        sessionId: t.Optional(t.String()),
      }),
    },
  );
