import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSteeringCommand } from '@koryphaios/shared';
import { publishRealtimeReconnect } from '$lib/stores/realtime-bus';

const { mockStore, mockToastError, mockCopyText } = vi.hoisted(() => ({
  mockStore: {
    getSteeringSnapshot: vi.fn<
      (
        sessionId: string,
        agentId: string,
      ) => {
        commands: AgentSteeringCommand[];
        paused: boolean;
        revision?: number;
      }
    >(),
    loadAgentSteeringQueue: vi.fn<(sessionId: string, agentId: string) => Promise<string[]>>(),
    editAgentSteering: vi.fn(async () => []),
    deleteAgentSteering: vi.fn(async () => []),
    reorderAgentSteering: vi.fn(async () => []),
    sendAgentSteeringNow: vi.fn(async () => []),
    pauseSteering: vi.fn(async () => []),
    dismissSteering: vi.fn(async () => []),
    resumeSteering: vi.fn(async () => []),
    clearSteering: vi.fn(async () => []),
    retrySteering: vi.fn(async () => []),
  },
  mockToastError: vi.fn(),
  mockCopyText: vi.fn(async () => undefined),
}));

vi.mock('$lib/stores/agents.svelte', () => ({
  agentStore: mockStore,
}));

vi.mock('$lib/stores/toast.svelte', () => ({
  toastStore: { error: mockToastError, success: vi.fn() },
}));

vi.mock('$lib/utils/clipboard', () => ({ copyText: mockCopyText }));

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
    mockStore.getSteeringSnapshot.mockReturnValue({ commands: [], paused: false });
    mockStore.loadAgentSteeringQueue.mockResolvedValue([]);
  });

  it('refreshes on selection and reconnect without subscribing the loader to its own snapshot', async () => {
    const revisions = new SvelteMap([['sess-1', 0]]);
    mockStore.loadAgentSteeringQueue.mockImplementation(async (sessionId) => {
      revisions.get(sessionId);
      return [];
    });
    const view = render(SteeringStatus, { props: { sessionId: 'sess-1' } });
    await waitFor(() => expect(mockStore.loadAgentSteeringQueue).toHaveBeenCalledTimes(1));
    revisions.set('sess-1', 1);
    await tick();
    expect(mockStore.loadAgentSteeringQueue).toHaveBeenCalledTimes(1);
    publishRealtimeReconnect();
    expect(mockStore.loadAgentSteeringQueue).toHaveBeenCalledTimes(2);
    await view.rerender({ sessionId: 'sess-2' });
    expect(mockStore.loadAgentSteeringQueue).toHaveBeenLastCalledWith('sess-2', 'kory-manager');
    expect(mockStore.loadAgentSteeringQueue).toHaveBeenCalledTimes(3);
  });

  it('allows pausing independently of stopping the run', async () => {
    mockStore.getSteeringSnapshot.mockReturnValue({
      commands: [makeCommand('cmd-a', 'Later', 2)],
      paused: false,
      revision: 6,
    });
    render(SteeringStatus, { props: { sessionId: 'sess-1', running: true } });
    await fireEvent.click(screen.getByRole('button', { name: 'Pause queue' }));
    expect(mockStore.pauseSteering).toHaveBeenCalledWith('sess-1', 'kory-manager');
  });
  it.each(['worker_thread_unavailable', 'legacy_input_incomplete', 'interrupted_run'])(
    'keeps %s reviewable without an unsafe retry',
    async (error) => {
      mockStore.getSteeringSnapshot.mockReturnValue({
        commands: [{ ...makeCommand('cmd-a', 'review', 2), status: 'uncertain', error }],
        paused: true,
        revision: 8,
      });
      render(SteeringStatus, { props: { sessionId: 'sess-1' } });
      expect(screen.getByRole('button', { name: 'Copy text' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      await fireEvent.click(screen.getByRole('button', { name: 'Dismiss message' }));
      await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(mockStore.dismissSteering).toHaveBeenCalledWith('sess-1', 'kory-manager', 'cmd-a', 8);
    },
  );

  it('recovers only held worker messages and copies or dismisses them through the worker queue', async () => {
    const held = {
      ...makeCommand('held', 'Review\nthe worker output', 0),
      agentId: 'worker-a',
      status: 'uncertain' as const,
      error: 'worker_thread_unavailable',
    };
    const workerCommands = new SvelteMap([
      [held.id, held],
      ['queued', { ...makeCommand('queued', 'Ordinary worker message', 1), agentId: held.agentId }],
      [
        'other',
        { ...held, id: 'other', content: 'Unrelated worker error', error: 'delivery failed' },
      ],
    ] as [string, AgentSteeringCommand][]);
    mockStore.getSteeringSnapshot.mockImplementation((sessionId, agentId) => ({
      commands:
        sessionId === 'sess-1' && agentId === held.agentId ? [...workerCommands.values()] : [],
      paused: false,
      revision: agentId === held.agentId ? 23 : 7,
    }));
    mockStore.loadAgentSteeringQueue.mockResolvedValueOnce([held.agentId]);
    mockStore.dismissSteering.mockImplementationOnce(async () => {
      workerCommands.delete(held.id);
      return [];
    });
    render(SteeringStatus, { props: { sessionId: 'sess-1' } });

    const queue = within(
      await screen.findByRole('region', { name: 'Worker messages awaiting review' }),
    );
    expect(mockStore.loadAgentSteeringQueue).toHaveBeenCalledWith('sess-1', held.agentId);
    expect(queue.getByText('Review the worker output')).toBeTruthy();
    expect(queue.queryByText('Ordinary worker message')).toBeNull();
    expect(queue.queryByText('Unrelated worker error')).toBeNull();
    expect(queue.queryByRole('button', { name: /retry|resume|run/i })).toBeNull();

    await fireEvent.click(queue.getByRole('button', { name: 'Copy text' }));
    expect(mockCopyText).toHaveBeenCalledWith(held.content);
    await fireEvent.click(queue.getByRole('button', { name: 'Dismiss worker message' }));
    expect(mockStore.dismissSteering).not.toHaveBeenCalled();
    const dialog = within(screen.getByRole('alertdialog'));
    await fireEvent.click(dialog.getByRole('button', { name: 'Dismiss' }));
    expect(mockStore.dismissSteering).toHaveBeenCalledWith('sess-1', held.agentId, held.id, 23);
    expect(screen.queryByRole('region', { name: 'Worker messages awaiting review' })).toBeNull();
  });

  it('ignores discovery from a chat that is no longer displayed', async () => {
    let resolveDiscovery!: (ids: string[]) => void;
    mockStore.loadAgentSteeringQueue.mockReturnValueOnce(
      new Promise<string[]>((resolve) => {
        resolveDiscovery = resolve;
      }),
    );
    const view = render(SteeringStatus, { props: { sessionId: 'sess-1' } });
    await waitFor(() =>
      expect(mockStore.loadAgentSteeringQueue).toHaveBeenCalledWith('sess-1', 'kory-manager'),
    );
    await view.rerender({ sessionId: 'sess-2' });
    resolveDiscovery(['worker-a']);
    await waitFor(() =>
      expect(mockStore.loadAgentSteeringQueue).toHaveBeenCalledWith('sess-2', 'kory-manager'),
    );
    expect(mockStore.loadAgentSteeringQueue).not.toHaveBeenCalledWith('sess-1', 'worker-a');
    expect(screen.queryByRole('region', { name: 'Worker messages awaiting review' })).toBeNull();
  });

  it('discovers worker messages after reconnecting to a restarted backend', async () => {
    const held = {
      ...makeCommand('held', 'Worker message from before the restart', 0),
      agentId: 'worker-a',
      status: 'uncertain' as const,
      error: 'worker_thread_unavailable',
    };
    mockStore.getSteeringSnapshot.mockImplementation((_sessionId, agentId) => ({
      commands: agentId === held.agentId ? [held] : [],
      paused: false,
      revision: 1,
    }));
    render(SteeringStatus, { props: { sessionId: 'sess-1' } });
    expect(screen.queryByText(held.content)).toBeNull();

    mockStore.loadAgentSteeringQueue.mockResolvedValueOnce([held.agentId]);
    publishRealtimeReconnect();
    expect(await screen.findByText(held.content)).toBeTruthy();
    expect(mockStore.loadAgentSteeringQueue).toHaveBeenCalledWith('sess-1', held.agentId);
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
    mockStore.getSteeringSnapshot.mockReturnValue({
      commands: [running, dispatching],
      paused: false,
    });
    render(SteeringStatus, { props: { sessionId: 'sess-1', running: true } });
    expect(screen.queryByTestId('steering-wait')).toBeNull();
  });

  it('renders a compact queue with inline edit, reorder, steer now, and remove controls', async () => {
    const first = makeCommand('cmd-1', 'First queued item', 1);
    const second = makeCommand('cmd-2', 'Second queued item', 2);
    mockStore.getSteeringSnapshot.mockReturnValue({
      commands: [first, second],
      paused: false,
      revision: 6,
    });

    render(SteeringStatus, { props: { sessionId: 'sess-1', running: true } });

    expect(screen.getByTestId('steering-wait-title').textContent).toContain('Queued (2)');
    expect(screen.getAllByTestId('steering-queue-row')).toHaveLength(2);

    // Inline edit the first item
    const editButtons = screen.getAllByTestId('steering-edit-btn');
    await fireEvent.click(editButtons[0]!);
    const initialInput = screen.getByTestId('steering-edit-input');
    expect(initialInput).toHaveFocus();
    await fireEvent.keyDown(initialInput, { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'First queued item' })).toHaveFocus();
    await fireEvent.click(screen.getAllByTestId('steering-edit-btn')[0]!);
    const input = screen.getByTestId('steering-edit-input') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: 'Updated first item' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(mockStore.editAgentSteering).toHaveBeenCalledWith(
      'sess-1',
      'kory-manager',
      'cmd-1',
      'Updated first item',
      6,
    );

    // Reorder the second item up before the first
    const moveUpButtons = screen.getAllByTestId('steering-move-up');
    await fireEvent.click(moveUpButtons[1]!);
    expect(mockStore.reorderAgentSteering).toHaveBeenCalledWith(
      'sess-1',
      'kory-manager',
      'cmd-2',
      'cmd-1',
      6,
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

  it('shows paused work and keeps uncertain delivery separate from the waiting count', async () => {
    mockStore.getSteeringSnapshot.mockReturnValue({
      paused: true,
      revision: 7,
      commands: [
        { ...makeCommand('first', 'Wait for me', 1), delivery: 'unsupported' },
        { ...makeCommand('uncertain', 'Check whether this arrived', 2), status: 'uncertain' },
      ],
    });
    render(SteeringStatus, { props: { sessionId: 'sess-1' } });
    expect(screen.getByText('Queue paused (1)')).toBeTruthy();
    expect(
      screen.getByText('Waiting for next safe point · live injection unavailable'),
    ).toBeTruthy();
    expect(screen.getByText('Delivery unconfirmed')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mockStore.retrySteering).toHaveBeenCalledWith('sess-1', 'kory-manager', 'uncertain');
    await fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(mockStore.resumeSteering).toHaveBeenCalledWith('sess-1', 'kory-manager');
    await fireEvent.click(screen.getByRole('button', { name: 'Clear Queue' }));
    expect(mockStore.clearSteering).not.toHaveBeenCalled();
    await fireEvent.click(screen.getAllByRole('button', { name: 'Clear Queue' })[1]!);
    expect(mockStore.clearSteering).toHaveBeenCalledWith('sess-1', 'kory-manager', 7);
  });
});
