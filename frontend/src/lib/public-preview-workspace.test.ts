import { describe, expect, it } from 'vitest';
import { resolveProjectIcon } from '@koryphaios/shared';
import {
  createPublicPreviewWorkspaceSnapshot,
  PUBLIC_PREVIEW_PROJECT_PATH,
} from './public-preview-workspace';

describe('fictional public preview workspace snapshot', () => {
  it('keeps the existing project path and exposes a concrete inline icon', () => {
    const snapshot = createPublicPreviewWorkspaceSnapshot();
    expect(snapshot.workspaceRoot).toBe('/demo');
    expect(snapshot.selectedProject).toBe('/demo/Northstar');
    expect(snapshot.selectedProject).toBe(PUBLIC_PREVIEW_PROJECT_PATH);
    expect(snapshot.projects).toHaveLength(1);
    expect(snapshot.revision).toBe('preview-workspace-v1');
    expect(snapshot.unavailableWorkspace).toBeNull();
    expect(snapshot.unavailableProject).toBeNull();
    const project = snapshot.projects[0];
    expect(project.path).toBe(snapshot.selectedProject);
    expect(project.name).toBe('Northstar');
    const identity = project.identity;
    if (!identity) throw new Error('Missing sample project identity');
    expect(identity.id).toBe('path:/demo/Northstar');
    expect(identity.name).toBe(project.name);
    expect(identity.assetUrl).toBeUndefined();
    expect(resolveProjectIcon(identity, identity.icon)).toEqual({
      mode: 'monogram',
      value: '\u2726',
      color: 'teal',
      shape: 'rounded-square',
    });
  });

  it('does not reuse mutable sample objects between initial and refreshed snapshots', () => {
    const initial = createPublicPreviewWorkspaceSnapshot();
    const later = createPublicPreviewWorkspaceSnapshot();
    expect(later).toEqual(initial);
    expect(later).not.toBe(initial);
    expect(later.projects).not.toBe(initial.projects);
    expect(later.projects[0]).not.toBe(initial.projects[0]);
    expect(later.projects[0].identity).not.toBe(initial.projects[0].identity);
    expect(later.projects[0].identity?.icon).not.toBe(initial.projects[0].identity?.icon);
    initial.projects[0].name = 'Changed locally';
    initial.projects.length = 0;
    expect(later.projects).toHaveLength(1);
    expect(later.projects[0].name).toBe('Northstar');
  });
});
