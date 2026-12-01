// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { SkillInvocationCatalogEntry } from './skill-invocations.svelte';

const { apiFetchMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
}));

vi.mock('$lib/api.svelte', () => ({ apiFetch: apiFetchMock }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));

const { skillInvocationStore } = await import('./skill-invocations.svelte');

function entry(name: string): SkillInvocationCatalogEntry {
  return {
    name,
    description: `${name} description`,
    source: 'personal',
    invocationMode: 'user-invoked',
    activation: [],
    bundled: false,
    collision: false,
  };
}

function catalogResponse(names: string[]): Response {
  return new Response(JSON.stringify({ ok: true, data: names.map(entry) }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('skillInvocationStore', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  test('loads invocation entries for a workspace context', async () => {
    apiFetchMock.mockResolvedValue(catalogResponse(['plan-mode']));

    await skillInvocationStore.load('/workspace/load-test');

    expect(skillInvocationStore.skills.map((skill) => skill.name)).toEqual(['plan-mode']);
    expect(skillInvocationStore.loaded).toBe(true);
    expect(skillInvocationStore.error).toBeNull();
  });

  test('serializes overlapping loads instead of binding stale workspace routing', async () => {
    const resolvers: Array<(response: Response) => void> = [];
    apiFetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const first = skillInvocationStore.load('/workspace/serial-a');
    const second = skillInvocationStore.load('/workspace/serial-b');
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1));

    resolvers[0]!(catalogResponse(['stale-skill']));
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2));
    resolvers[1]!(catalogResponse(['current-skill']));
    await Promise.all([first, second]);

    expect(skillInvocationStore.skills.map((skill) => skill.name)).toEqual(['current-skill']);
  });

  test('clears the previous workspace catalog while the replacement is loading', async () => {
    apiFetchMock.mockResolvedValueOnce(catalogResponse(['before-switch']));
    await skillInvocationStore.load('/workspace/before-switch');
    expect(skillInvocationStore.skills).toHaveLength(1);

    let resolveReplacement!: (response: Response) => void;
    apiFetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveReplacement = resolve;
        }),
    );
    const replacement = skillInvocationStore.load('/workspace/after-switch');

    expect(skillInvocationStore.skills).toEqual([]);
    expect(skillInvocationStore.loaded).toBe(false);

    resolveReplacement(catalogResponse(['after-switch']));
    await replacement;
    expect(skillInvocationStore.skills.map((skill) => skill.name)).toEqual(['after-switch']);
  });
});
