import { fireEvent, render, screen } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import WorkspaceAdd from './WorkspaceAdd.svelte';
import type { AgentRailState } from './useAgentRail.svelte';
import type { WorkspaceTabs } from './workspace-tabs.svelte';

vi.mock('$lib/demo-flags', () => ({ isPublicPreview: true }));

it('uses the real Plus menu for sample workspace views and refuses desktop-only entries', async () => {
  const open = vi.fn(async (_kind: string) => {});
  const filePicker = vi.fn();
  const openFiles = vi.fn();
  const stopAgent = vi.fn();
  const selectAgent = vi.fn();
  render(WorkspaceAdd, {
    props: {
      rail: { selectAgent, stopAgent } as unknown as AgentRailState,
      workspace: { open, filePicker, openFiles } as unknown as WorkspaceTabs,
      notesEnabled: true,
      desktop: false,
    },
  });

  expect(screen.queryByLabelText('Open local files')).toBeNull();
  // The fixture exposes only file-type metadata, not file contents. Preventing
  // browser defaults is essential even though the preview does not open files.
  const readFiles = vi.fn(() => {
    throw new Error('Preview must not read local files');
  });
  for (const type of ['dragover', 'drop', 'paste']) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', {
      value: {
        types: ['Files'],
        get files() {
          return readFiles();
        },
      },
    });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
  expect(readFiles).not.toHaveBeenCalled();
  await fireEvent.click(screen.getByRole('button', { name: 'New workspace tab' }));
  const views = [
    ['New side chat', 'chat'],
    ['Open terminal', 'terminal'],
    ['Open note', 'notes'],
    ['View changes', 'changes'],
    ['Scheduled tasks', 'schedules'],
    ['New browser tab', 'browser'],
    ['Show app window', 'window'],
    ['View plan', 'plan'],
  ];
  for (const [label] of views) {
    expect(screen.getByRole('menuitem', { name: label })).toBeEnabled();
  }
  expect(screen.getByRole('menuitem', { name: 'Open files…' })).toBeDisabled();
  expect(screen.queryByRole('menuitem', { name: 'Agents' })).toBeNull();
  for (const [label] of views) {
    if (!screen.queryByRole('menuitem', { name: label }))
      await fireEvent.click(screen.getByRole('button', { name: 'New workspace tab' }));
    await fireEvent.click(screen.getByRole('menuitem', { name: label }));
  }
  expect(open.mock.calls.map((call) => call[0])).toEqual(views.map(([, kind]) => kind));
  expect(filePicker).not.toHaveBeenCalled();
  expect(openFiles).not.toHaveBeenCalled();
  expect(stopAgent).not.toHaveBeenCalled();
  expect(selectAgent).not.toHaveBeenCalled();
});
