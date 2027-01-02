import { fireEvent, render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import WorkspaceIconContextMenu from './WorkspaceIconContextMenu.svelte';

describe('WorkspaceIconContextMenu', () => {
  it('offers workspace-level quick actions', async () => {
    const onaction = vi.fn();
    const onclose = vi.fn();

    render(WorkspaceIconContextMenu, {
      props: {
        id: 'workspace-icon-menu-documents',
        workspaceName: 'Documents',
        workspacePath: '/tmp/Documents',
        x: 20,
        y: 30,
        expanded: true,
        onaction,
        onclose,
      },
    });

    expect(screen.getByRole('menu', { name: 'Actions for Documents workspace' })).toBeVisible();
    await fireEvent.click(screen.getByRole('menuitem', { name: /New project here/i }));

    expect(onaction).toHaveBeenCalledWith('new_project');
    expect(onclose).toHaveBeenCalledOnce();
  });

  it('keeps collapse navigation when sample project creation is unavailable', async () => {
    const onaction = vi.fn();
    const onclose = vi.fn();

    render(WorkspaceIconContextMenu, {
      props: {
        id: 'workspace-icon-menu-demo',
        workspaceName: 'demo',
        workspacePath: '/demo',
        x: 20,
        y: 30,
        expanded: true,
        allowProjectCreation: false,
        onaction,
        onclose,
      },
    });

    expect(screen.queryByRole('menuitem', { name: /New project here/i })).toBeNull();
    await fireEvent.click(screen.getByRole('menuitem', { name: /Collapse workspace/i }));
    expect(onaction).toHaveBeenCalledWith('workspace_toggle');
    expect(onaction).toHaveBeenCalledOnce();
    expect(onclose).toHaveBeenCalledOnce();
  });
});
