// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));

vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));

import MemoryEditor from './MemoryEditor.svelte';
import { DEFAULT_SETTINGS, memoryStore } from '$lib/stores/memory.svelte';
import { projectStore } from '$lib/stores/project.svelte';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function filePayload(path: string, content: string, exists = true) {
  return {
    path,
    content,
    exists,
    lastModified: exists ? 1_700_000_000_000 : null,
    size: content.length,
    revision: exists ? `rev:${path}:${content.length}` : null,
  };
}

describe('MemoryEditor', () => {
  beforeEach(() => {
    projectStore.setProject('/test-memory-ui');
    memoryStore.beginProjectTransition();
    mocks.apiFetch.mockReset();
  });

  afterEach(() => {
    projectStore.setProject(null);
    memoryStore.beginProjectTransition();
  });

  it('groups project and universal sources cleanly and loads universal rules and preferences', async () => {
    mocks.apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const path = new URL(url, window.location.origin).pathname;
      const method = init?.method ?? 'GET';
      if (path === '/api/memory/project') {
        return jsonResponse({
          ok: true,
          data: filePayload('project', '# Project Memory\n\n- Built with Svelte 5'),
        });
      }
      if (path === '/api/memory/settings') {
        return jsonResponse({ ok: true, data: DEFAULT_SETTINGS });
      }
      if (path === '/api/memory/documents') {
        return jsonResponse({ ok: true, data: [] });
      }
      if (path === '/api/memory/universal/documents') {
        return jsonResponse({ ok: true, data: [] });
      }
      if (path === '/api/memory/universal-rules') {
        return jsonResponse({
          ok: true,
          data: filePayload('universal-rules', '# Universal Rules\n\n- Always run typecheck'),
        });
      }
      if (path === '/api/memory/universal-preferences' && method === 'GET') {
        return jsonResponse({
          ok: true,
          data: filePayload('universal-preferences', '', false),
        });
      }
      if (path === '/api/memory/universal-preferences/init' && method === 'POST') {
        return jsonResponse({
          ok: true,
          data: filePayload(
            'universal-preferences',
            '# Universal User Preferences\n\n- Keep answers concise',
          ),
        });
      }
      if (path === '/api/memory/semantic-status' || path === '/api/memory/external/providers') {
        return jsonResponse({ ok: true, data: [] });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    const { container, unmount } = render(MemoryEditor);

    expect(await screen.findByText('Built with Svelte 5')).toBeTruthy();

    // Two clean scope groups with all 6 built-in sources
    expect(screen.getByText('This project')).toBeTruthy();
    expect(screen.getByText('Universal')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Project memory/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Project rules/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Session memory/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Universal memory/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Universal preferences/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Universal rules/i })).toBeTruthy();

    // No overbordering on structural chrome
    const aside = container.querySelector('.memory-library');
    const heading = container.querySelector('.memory-document-heading');
    expect(aside?.className).not.toMatch(/\bborder-/);
    expect(heading?.className).not.toMatch(/\bborder-/);

    // Switch to Universal rules
    await fireEvent.click(screen.getByRole('button', { name: /Universal rules/i }));
    expect(await screen.findByText('Always run typecheck')).toBeTruthy();

    // Switch to Universal preferences (uninitialized) and initialize it
    await fireEvent.click(screen.getByRole('button', { name: /Universal preferences/i }));
    expect(await screen.findByText('Set your working preferences')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: /Initialize/i }));
    expect(await screen.findByText('Keep answers concise')).toBeTruthy();

    // Context settings drawer opens without border-y / divide-y clutter
    await fireEvent.click(screen.getByRole('button', { name: /Context settings/i }));
    const policy = container.querySelector('.memory-policy');
    expect(policy).toBeTruthy();
    expect(policy?.className).not.toMatch(/\bborder-/);
    expect(policy?.querySelector('.divide-y, .border-y, .border-b')).toBeNull();

    unmount();
  });

  it('defaults new documents to Universal scope when viewing a universal source and creates them', async () => {
    let universalDocs: Array<{ name: string; path: string; kind: 'memory' | 'rules' }> = [];
    mocks.apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const path = new URL(url, window.location.origin).pathname;
      const method = init?.method ?? 'GET';
      if (path === '/api/memory/project') {
        return jsonResponse({ ok: true, data: filePayload('project', '# Project') });
      }
      if (path === '/api/memory/settings') {
        return jsonResponse({ ok: true, data: DEFAULT_SETTINGS });
      }
      if (path === '/api/memory/documents') {
        return jsonResponse({ ok: true, data: [] });
      }
      if (path === '/api/memory/universal/documents' && method === 'GET') {
        return jsonResponse({ ok: true, data: universalDocs });
      }
      if (path === '/api/memory/universal/documents' && method === 'POST') {
        universalDocs = [{ name: 'writing-style.md', path: 'rules/writing-style.md', kind: 'rules' }];
        return jsonResponse({ ok: true, data: universalDocs[0] });
      }
      if (path === '/api/memory/universal/documents/rules/writing-style.md' && method === 'GET') {
        return jsonResponse({
          ok: true,
          data: filePayload('universal/rules/writing-style.md', '# Writing style\n\n- Be direct'),
        });
      }
      if (path === '/api/memory/universal-rules') {
        return jsonResponse({ ok: true, data: filePayload('universal-rules', '# Universal Rules') });
      }
      if (path === '/api/memory/semantic-status' || path === '/api/memory/external/providers') {
        return jsonResponse({ ok: true, data: [] });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    const { unmount } = render(MemoryEditor);
    await screen.findByRole('button', { name: /Universal rules/i });

    await fireEvent.click(screen.getByRole('button', { name: /Universal rules/i }));
    await fireEvent.click(screen.getByRole('button', { name: /New document/i }));

    const nameInput = screen.getByLabelText('Memory document name');
    await fireEvent.input(nameInput, { target: { value: 'writing-style' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Rule' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(await screen.findByText('Be direct')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /writing-style/i })).toBeTruthy();
    });

    unmount();
  });
});
