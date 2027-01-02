import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import WorkspaceAdd from './WorkspaceAdd.svelte';
import type { AgentRailState } from './useAgentRail.svelte';
import type { WorkspaceTabs } from './workspace-tabs.svelte';

function setup() {
  const rail = {
    sessionId: 's1',
    activityAgents: [
      {
        identity: { id: 'idle', name: 'Idle worker' },
        status: 'idle',
        closed: true,
      },
      { identity: { id: 'live', name: 'Live worker' }, status: 'thinking' },
    ],
    selectAgent: vi.fn(),
    stopAgent: vi.fn(async () => {}),
  } as unknown as AgentRailState;
  render(WorkspaceAdd, {
    props: {
      rail,
      workspace: {} as WorkspaceTabs,
      notesEnabled: true,
      desktop: true,
    },
  });
  return rail;
}

describe('Agents in Workspace Plus', () => {
  it('expands on focus, opens a detached idle worker and does not cancel', async () => {
    const rail = setup();
    await fireEvent.click(screen.getByRole('button', { name: 'New workspace tab' }));
    const trigger = screen.getByRole('menuitem', { name: 'Agents' });
    trigger.focus();
    await fireEvent.focus(trigger);
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Open Idle worker (idle)' }));
    expect(rail.selectAgent).toHaveBeenCalledWith('idle');
    expect(rail.stopAgent).not.toHaveBeenCalled();
  });
  it('supports keyboard navigation from Plus to the existing-agent list', async () => {
    setup();
    const plus = screen.getByRole('button', { name: 'New workspace tab' });
    await fireEvent.keyDown(plus, { key: 'ArrowDown' });
    const first = screen.getByRole('menuitem', { name: 'New side chat' });
    await waitFor(() => expect(document.activeElement).toBe(first));
    await fireEvent.keyDown(first, { key: 'End' });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Agents' })),
    );
    await fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(
      screen.getByRole('menuitem', { name: 'Open Idle worker (idle)' }),
    );
    await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(document.activeElement).toBe(plus);
  });
  it('does not pretend to create an agent without durable admission', async () => {
    setup();
    await fireEvent.click(screen.getByRole('button', { name: 'New workspace tab' }));
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Agents' }));
    expect(screen.getByRole('menuitem', { name: 'Create subagent…' })).toBeDisabled();
    expect(
      screen.getByText('Direct creation is not yet available. Ask the manager to delegate.'),
    ).toBeTruthy();
  });
  it('uses explicit Stop for the live worker only', async () => {
    const rail = setup();
    await fireEvent.click(screen.getByRole('button', { name: 'New workspace tab' }));
    await fireEvent.pointerEnter(screen.getByRole('menuitem', { name: 'Agents' }));
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop Live worker' }));
    expect(rail.stopAgent).toHaveBeenCalledWith('live');
    expect(rail.selectAgent).not.toHaveBeenCalled();
    expect(screen.queryByRole('menuitem', { name: 'Stop Idle worker' })).toBeNull();
  });
});
