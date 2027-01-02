import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));

vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));

import { memoryStore, DEFAULT_SETTINGS } from './memory.svelte';
import { projectStore } from './project.svelte';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function memoryFile(content: string) {
  return {
    path: 'memory/project.md',
    content,
    exists: true,
    lastModified: 1,
    size: content.length,
    revision: `revision:${content}`,
  };
}

beforeEach(() => {
  projectStore.setProject('/test-memory-project');
  memoryStore.beginProjectTransition();
  mocks.apiFetch.mockReset();
});

afterEach(() => {
  projectStore.setProject(null);
  memoryStore.beginProjectTransition();
});

describe('Memory source loading', () => {
  it('loads only the visible project source, settings, and document indexes initially', async () => {
    mocks.apiFetch.mockImplementation(async (url: string) => {
      const path = new URL(url, window.location.origin).pathname;
      if (path.endsWith('/api/memory/project')) {
        return jsonResponse({ ok: true, data: memoryFile('project') });
      }
      if (path.endsWith('/api/memory/settings')) {
        return jsonResponse({ ok: true, data: DEFAULT_SETTINGS });
      }
      if (path.endsWith('/api/memory/documents')) {
        return jsonResponse({ ok: true, data: [] });
      }
      if (path.endsWith('/api/memory/universal/documents')) {
        return jsonResponse({ ok: true, data: [] });
      }
      throw new Error(`Unexpected eager request: ${path}`);
    });

    await memoryStore.loadAllMemory('session-that-must-remain-lazy');

    const paths = mocks.apiFetch.mock.calls.map(
      ([url]) => new URL(String(url), window.location.origin).pathname,
    );
    expect(paths).toEqual(
      expect.arrayContaining([
        '/api/memory/project',
        '/api/memory/settings',
        '/api/memory/documents',
        '/api/memory/universal/documents',
      ]),
    );
    expect(paths).toHaveLength(4);
    expect(paths).not.toContain('/api/memory/universal');
    expect(paths).not.toContain('/api/memory/universal-rules');
    expect(paths).not.toContain('/api/memory/universal-preferences');
    expect(paths).not.toContain('/api/memory/rules');
    expect(paths).not.toContain('/api/memory/sessions/session-that-must-remain-lazy');
  });

  it('loads, initializes, and saves universal rules and universal preferences on demand', async () => {
    mocks.apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const path = new URL(url, window.location.origin).pathname;
      const method = init?.method ?? 'GET';
      if (path === '/api/memory/universal-rules' && method === 'GET') {
        return jsonResponse({ ok: true, data: memoryFile('# Universal Rules\n- Stay concise') });
      }
      if (path === '/api/memory/universal-preferences' && method === 'GET') {
        return jsonResponse({ ok: true, data: memoryFile('# Preferences\n- No filler') });
      }
      if (path === '/api/memory/universal-rules' && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { content: string };
        return jsonResponse({ ok: true, data: memoryFile(body.content) });
      }
      if (path === '/api/memory/universal-preferences/init' && method === 'POST') {
        return jsonResponse({ ok: true, data: memoryFile('# Universal User Preferences') });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    await memoryStore.loadBuiltIn('universal-rules');
    await memoryStore.loadBuiltIn('universal-preferences');
    expect(memoryStore.universalRules?.content).toContain('Stay concise');
    expect(memoryStore.universalPreferences?.content).toContain('No filler');

    const saved = await memoryStore.saveUniversalRules(
      '# Universal Rules\n- Keep answers direct',
      memoryStore.universalRules?.revision,
    );
    expect(saved).toBe(true);
    expect(memoryStore.universalRules?.content).toContain('Keep answers direct');

    await memoryStore.initializeUniversalPreferences();
    expect(memoryStore.universalPreferences?.content).toContain('Universal User Preferences');
  });

  it('creates, loads, saves, and deletes extra universal documents', async () => {
    let docs = [{ name: 'style.md', path: 'rules/style.md', kind: 'rules' as const }];
    mocks.apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const path = new URL(url, window.location.origin).pathname;
      const method = init?.method ?? 'GET';
      if (path === '/api/memory/universal/documents' && method === 'POST') {
        return jsonResponse({ ok: true, data: docs[0] });
      }
      if (path === '/api/memory/universal/documents' && method === 'GET') {
        return jsonResponse({ ok: true, data: docs });
      }
      if (path === '/api/memory/universal/documents/rules/style.md' && method === 'GET') {
        return jsonResponse({ ok: true, data: memoryFile('# Style') });
      }
      if (path === '/api/memory/universal/documents/rules/style.md' && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { content: string };
        return jsonResponse({ ok: true, data: memoryFile(body.content) });
      }
      if (path === '/api/memory/universal/documents/rules/style.md' && method === 'DELETE') {
        docs = [];
        return jsonResponse({ ok: true, data: { deleted: true } });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    const created = await memoryStore.createUniversalDocument('style', 'rules');
    expect(created?.name).toBe('style.md');
    expect(memoryStore.universalDocuments).toHaveLength(1);
    expect(memoryStore.universalDocuments[0]?.scope).toBe('universal');

    const loaded = await memoryStore.loadUniversalDocument('style.md', 'rules');
    expect(loaded?.content).toBe('# Style');

    const saved = await memoryStore.saveUniversalDocument(
      'style.md',
      'rules',
      '# Style\n- Use Bun',
      loaded?.revision,
    );
    expect(saved?.content).toContain('Use Bun');

    const deleted = await memoryStore.deleteUniversalDocument('style.md', 'rules');
    expect(deleted).toBe(true);
    expect(memoryStore.universalDocuments).toHaveLength(0);
  });

  it('keeps failures independent for each Memory source', async () => {
    mocks.apiFetch.mockImplementation(async (url: string) => {
      const path = new URL(url, window.location.origin).pathname;
      return jsonResponse(
        { ok: false, error: path.endsWith('/rules') ? 'Rules unavailable' : 'Project unavailable' },
        503,
      );
    });

    await Promise.all([memoryStore.loadProjectMemory(), memoryStore.loadRules()]);

    expect(memoryStore.errorFor('project')).toBe('Project unavailable');
    expect(memoryStore.errorFor('rules')).toBe('Rules unavailable');
  });

  it('ignores a stale response after a newer request for the same source wins', async () => {
    let resolveOld!: (response: Response) => void;
    const oldResponse = new Promise<Response>((resolve) => {
      resolveOld = resolve;
    });
    mocks.apiFetch
      .mockImplementationOnce(() => oldResponse)
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          data: memoryFile('newest'),
          scope: { kind: 'workspace', name: 'Current workspace' },
        }),
      );

    const oldLoad = memoryStore.loadProjectMemory();
    const newLoad = memoryStore.loadProjectMemory();
    await newLoad;
    resolveOld(
      jsonResponse({
        ok: true,
        data: memoryFile('stale'),
        scope: { kind: 'project', name: 'Old project' },
      }),
    );
    await oldLoad;

    expect(memoryStore.project?.content).toBe('newest');
    expect(memoryStore.storageScope).toEqual({ kind: 'workspace', name: 'Current workspace' });
  });

  it('does not reuse a request identity for a global source after a project transition', async () => {
    let resolveOld!: (response: Response) => void;
    const oldResponse = new Promise<Response>((resolve) => {
      resolveOld = resolve;
    });
    mocks.apiFetch
      .mockImplementationOnce(() => oldResponse)
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: memoryFile('new universal') }));

    const oldLoad = memoryStore.loadUniversalMemory();
    projectStore.setProject('/test-memory-project-b');
    memoryStore.beginProjectTransition();
    await memoryStore.loadUniversalMemory();
    resolveOld(jsonResponse({ ok: true, data: memoryFile('stale universal') }));
    await oldLoad;

    expect(memoryStore.universal?.content).toBe('new universal');
  });
});
