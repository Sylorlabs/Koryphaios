import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsScopeBar from './SettingsScopeBar.svelte';

const mocks = vi.hoisted(() => ({
  setScope: vi.fn(),
  selectProjectNavigation: vi.fn(),
  toastError: vi.fn(),
  projectState: { currentPath: '/ws/asterbridge' as string | null, scope: 'project' as 'project' | 'all' },
}));

vi.mock('$lib/stores/project.svelte', () => ({
  projectStore: {
    get currentPath() { return mocks.projectState.currentPath; },
    get scope() { return mocks.projectState.scope; },
    get workspaceProjects() { return [{ path: '/ws/asterbridge', name: 'AsterBridge', modifiedAt: 0 }]; },
    get openProjects() { return ['/ws/asterbridge']; },
    setScope: mocks.setScope,
  },
  currentProjectIdentity: () => ({ name: 'AsterBridge' }),
  projectDisplayName: (path: string) => path.split('/').at(-1) ?? path,
  projectIdentityFor: (entry: { name: string }) => ({ name: entry.name }),
}));
vi.mock('$lib/stores/devices.svelte', () => ({ deviceStore: { status: null } }));
vi.mock('$lib/utils/project-navigation', () => ({
  selectProjectNavigation: mocks.selectProjectNavigation,
}));
vi.mock('$lib/stores/toast.svelte', () => ({ toastStore: { error: mocks.toastError } }));

beforeEach(() => {
  mocks.setScope.mockReset();
  mocks.toastError.mockReset();
  mocks.selectProjectNavigation.mockReset();
  mocks.selectProjectNavigation.mockResolvedValue({ ok: true, snapshot: {} });
  mocks.projectState.currentPath = '/ws/asterbridge';
  mocks.projectState.scope = 'project';
});
afterEach(() => cleanup());

describe('SettingsScopeBar in Notes', () => {
  it('shows All projects while all-projects scope is active, even with a selected project', () => {
    mocks.projectState.scope = 'all';
    render(SettingsScopeBar, { projectLabel: 'Project', showProjectName: true });
    expect(screen.getByRole('button', { name: /All projects/ })).toBeTruthy();
  });

  it('shows the concrete project name in project scope', () => {
    render(SettingsScopeBar, { projectLabel: 'Project', showProjectName: true });
    expect(screen.getByRole('button', { name: /AsterBridge/ })).toBeTruthy();
  });

  it('selecting All projects applies all scope without navigating projects', async () => {
    render(SettingsScopeBar, { projectLabel: 'Project', showProjectName: true });
    await fireEvent.click(screen.getByRole('button', { name: /AsterBridge/ }));
    await fireEvent.click(screen.getByRole('option', { name: /All projects/ }));
    expect(mocks.setScope).toHaveBeenCalledWith('all');
    expect(mocks.selectProjectNavigation).not.toHaveBeenCalled();
  });
});
