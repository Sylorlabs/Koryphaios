import { fireEvent, render, screen } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSteeringCommand } from '@koryphaios/shared';

const { mockStore, mockToastError } = vi.hoisted(() => ({
  mockStore: {
    getAgentSteeringQueue: vi.fn<() => AgentSteeringCommand[]>(),
    loadAgentSteeringQueue: vi.fn(async () => undefined),
    editAgentSteering: vi.fn(async () => []),
    deleteAgentSteering: vi.fn(async () => []),
    reorderAgentSteering: vi.fn(async () => []),
    sendAgentSteeringNow: vi.fn(async () => []),
  },
  mockToastError: vi.fn(),
}));

vi.mock('$lib/stores/agents.svelte', () => ({
  agentStore: mockStore,
}));

vi.mock('$lib/stores/toast.svelte', () => ({
  toastStore: { error: mockToastError },
}));

import SteeringStatus from './SteeringStatus.svelte';

function makeCommand(id: string, content: string, position: number): AgentSteeringCommand {
  return {
    id,
    sessionId: 'sess-1',
    agentId: 'kory-manager',
    content,
    status: 'queued',
    position,
    createdAt: 1_000 + position,
    updatedAt: 1_000 + position,
  };
}

describe('SteeringStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStore.getAgentSteeringQueue.mockReturnValue([]);
  });

  it('renders nothing when no messages are queued', () => {
    render(SteeringStatus, { props: { sessionId: 'sess-1', running: true } });
    expect(screen.queryByTestId('steering-wait')).toBeNull();
  });

  it('hides dispatching and running rows that are already sent', () => {
    const running = { ...makeCommand('cmd-run', 'Already sent', 1), status: 'running' as const };
    const dispatching = {
      ...makeCommand('cmd-dispatch', 'Also sent', 2),
      status: 'dispatching' as const,
    };
    mockStore.getAgentSteeringQueue.mockReturnValue([running, dispatching]);
    render(SteeringStatus, { props: { sessionId: 'sess-1', running: true } });
    expect(screen.queryByTestId('steering-wait')).toBeNull();
  });

  it('renders a compact queue with inline edit, reorder, steer now, and remove controls', async () => {
    const first = makeCommand('cmd-1', 'First queued item', 1);
    const second = makeCommand('cmd-2', 'Second queued item', 2);
    mockStore.getAgentSteeringQueue.mockReturnValue([first, second]);

    render(SteeringStatus, { props: { sessionId: 'sess-1', running: true } });

    expect(screen.getByTestId('steering-wait-title').textContent).toContain('Queued (2)');
    expect(screen.getAllByTestId('steering-queue-row')).toHaveLength(2);

    // Inline edit the first item
    const editButtons = screen.getAllByTestId('steering-edit-btn');
    await fireEvent.click(editButtons[0]!);
    const input = screen.getByTestId('steering-edit-input') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: 'Updated first item' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(mockStore.editAgentSteering).toHaveBeenCalledWith(
      'sess-1',
      'kory-manager',
      'cmd-1',
      'Updated first item',
    );

    // Reorder the second item up before the first
    const moveUpButtons = screen.getAllByTestId('steering-move-up');
    await fireEvent.click(moveUpButtons[1]!);
    expect(mockStore.reorderAgentSteering).toHaveBeenCalledWith(
      'sess-1',
      'kory-manager',
      'cmd-2',
      'cmd-1',
    );

    // Steer now interrupts the running turn with the selected queued item
    const steerNowButtons = screen.getAllByTestId('steering-send-now');
    await fireEvent.click(steerNowButtons[1]!);
    expect(mockStore.sendAgentSteeringNow).toHaveBeenCalledWith('sess-1', 'kory-manager', 'cmd-2');

    // Remove deletes the queued item
    const deleteButtons = screen.getAllByTestId('steering-delete-btn');
    await fireEvent.click(deleteButtons[0]!);
    expect(mockStore.deleteAgentSteering).toHaveBeenCalledWith('sess-1', 'kory-manager', 'cmd-1');
  });
});
