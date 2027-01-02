import { fireEvent, render, screen } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import WorkspaceAdd from './WorkspaceAdd.svelte';
import type { AgentRailState } from './useAgentRail.svelte';
import type { WorkspaceTabs } from './workspace-tabs.svelte';

vi.mock('$lib/demo-flags', () => ({ isPublicPreview: true }));

it('uses the real Plus menu, permits the sample Plan, and refuses desktop-only entries', async () => {
  const open = vi.fn(async () => {});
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
  const readFiles = vi.fn(() => { throw new Error('Preview must not read local files'); });
  for (const type of ['dragover', 'drop', 'paste']) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', {
      value: { types: ['Files'], get files() { return readFiles(); } },
    });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
  expect(readFiles).not.toHaveBeenCalled();
  await fireEvent.click(screen.getByRole('button', { name: 'New workspace tab' }));
  for (const label of ['New side chat', 'Open terminal', 'Open note', 'Open files…',
    'View changes', 'Scheduled tasks', 'New browser tab', 'Show app window']) {
    expect(screen.getByRole('menuitem', { name: label })).toBeDisabled();
  }
  expect(screen.queryByRole('menuitem', { name: 'Agents' })).toBeNull();
  await fireEvent.click(screen.getByRole('menuitem', { name: 'View plan' }));
  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith('plan');
  expect(filePicker).not.toHaveBeenCalled();
  expect(openFiles).not.toHaveBeenCalled();
  expect(stopAgent).not.toHaveBeenCalled();
  expect(selectAgent).not.toHaveBeenCalled();
});
