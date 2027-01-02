import { fireEvent, render } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import type { FeedEntryLocal } from '$lib/types';

vi.mock('$lib/api.svelte', () => ({
  apiFetch: vi.fn(),
  parseJsonResponse: async (response: Response) => response.json(),
}));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/stores/sessions.svelte', () => ({
  sessionStore: { activeSessionId: 'session-1', sessions: [], fetchMessages: vi.fn() },
}));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    loadSessionMessages: vi.fn(),
    setEntryVisibility: vi.fn(),
    rewind: vi.fn(),
    rewindPreviewLoadingHash: '',
  },
}));
vi.mock('$lib/stores/project.svelte', () => ({ projectStore: { currentPath: '/tmp/project' } }));
vi.mock('$lib/stores/auth.svelte', () => ({ authStore: { token: undefined } }));
vi.mock('$lib/stores/agent-settings.svelte', () => ({
  agentSettingsStore: { settings: { reasoningExpandedByDefault: false } },
}));
vi.mock('$lib/stores/toast.svelte', () => ({
  toastStore: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
}));

import FeedEntry from './FeedEntry.svelte';

function skillEntry(overrides: Partial<FeedEntryLocal> = {}): FeedEntryLocal {
  return {
    id: 'skill-row',
    timestamp: 100,
    type: 'skill',
    agentId: 'kory-manager',
    agentName: 'Kory',
    glowClass: 'glow-kory',
    text: 'critic-auto-selection',
    metadata: {
      skillName: 'critic-auto-selection',
      representation: 'full',
      content: '### critic-auto-selection v1\nFull skill guidance body.',
      reason: 'Pinned explicitly for this task',
    },
    ...overrides,
  };
}

function renderEntry(entry: FeedEntryLocal) {
  return render(FeedEntry, {
    props: {
      entry,
      isSelected: false,
      isExpanded: false,
      onSelect: vi.fn(),
      onToggleGroup: vi.fn(),
      onDelete: vi.fn(),
    },
  });
}

describe('FeedEntry skill chips', () => {
  it('explains the representation instead of showing a bare "full" badge', () => {
    const { container } = renderEntry(skillEntry());
    expect(container.textContent).toContain('Used skill');
    expect(container.textContent).toContain('“critic-auto-selection”');
    expect(container.textContent).toContain('Full instructions');
    expect(container.textContent).not.toMatch(/critic-auto-selection”\s*full\b/);
  });

  it('expands to show the injected skill contents and reason', async () => {
    const { container, getByRole } = renderEntry(skillEntry());
    const trigger = getByRole('button', { name: /Used skill/ });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('Full skill guidance body.');

    await fireEvent.click(trigger);

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Pinned explicitly for this task');
    expect(container.textContent).toContain('Full skill guidance body.');
    expect(container.querySelector('pre')?.textContent).toContain('### critic-auto-selection v1');
  });

  it('labels compact and minimal guidance clearly', () => {
    const compact = renderEntry(
      skillEntry({ id: 'skill-compact', metadata: { representation: 'compact', content: 'short' } }),
    );
    expect(compact.container.textContent).toContain('Compact instructions');
    compact.unmount();

    const minimal = renderEntry(
      skillEntry({ id: 'skill-minimal', metadata: { representation: 'minimal', content: 'core' } }),
    );
    expect(minimal.container.textContent).toContain('Key points only');
  });
});
