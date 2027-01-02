import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import Host from './goal-scope-test-host.svelte';
const mocks = vi.hoisted(() => ({ create: vi.fn(), drive: vi.fn() }));
vi.mock('$lib/stores/sessions.svelte', () => ({ sessionStore: { activeSessionId: 'main' } }));
vi.mock('$lib/stores/project.svelte', () => ({ projectStore: { currentPath: '/project' } }));
vi.mock('$lib/stores/goals.svelte', () => ({
  goalStore: { create: mocks.create, drive: mocks.drive },
}));
vi.mock('$lib/stores/goal-display.svelte', () => ({ goalDisplayStore: { update: vi.fn() } }));
vi.mock('$lib/stores/agent-settings.svelte', () => ({
  agentSettingsStore: { settings: { automaticGoalDriving: true } },
}));
vi.mock('$lib/utils/local-form-drafts', () => ({
  loadLocalFormDraft: () => ({}),
  saveLocalFormDraft: vi.fn(),
}));
it('opens only the target goal composer and creates/drives in the side checkout with side model', async () => {
  mocks.create.mockResolvedValue({ id: 'g' });
  render(Host, { sessionId: 'main' });
  render(Host, { sessionId: 'side' });
  window.dispatchEvent(
    new CustomEvent('kory:goal-action', {
      cancelable: true,
      detail: { action: 'goal_create', sessionId: 'side', objective: 'Side objective' },
    }),
  );
  await waitFor(() => expect(screen.getByTestId('side')).toHaveTextContent('open:Side objective'));
  expect(screen.getByTestId('main')).toHaveTextContent('closed:');
  await fireEvent.click(screen.getByRole('button', { name: 'Save side' }));
  await waitFor(() =>
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'session', sessionId: 'side', objective: 'Side objective' }),
    ),
  );
  expect(mocks.drive).toHaveBeenCalledWith('g', {
    sessionId: 'side',
    model: 'provider:model-side',
  });
});
