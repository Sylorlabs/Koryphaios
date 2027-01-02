import type { WorkspaceNavigationSnapshot } from '$lib/stores/project.svelte';

export const PUBLIC_PREVIEW_PROJECT_PATH = '/demo/Northstar';

export function isPublicPreviewSessionId(id: string | null | undefined): boolean {
  return id === 'pv-chart' || id === 'pv-plan' || id === 'pv-models';
}

/** The restricted preview's one fictional workspace, never a desktop discovery result.
 * Return fresh values for both initial rendering and later in-memory API reads.
 */
export function createPublicPreviewWorkspaceSnapshot(): WorkspaceNavigationSnapshot {
  return {
    workspaceRoot: '/demo',
    selectedProject: PUBLIC_PREVIEW_PROJECT_PATH,
    projects: [
      {
        path: PUBLIC_PREVIEW_PROJECT_PATH,
        name: 'Northstar',
        modifiedAt: 0,
        identity: {
          id: 'path:/demo/Northstar',
          name: 'Northstar',
          // The actual ProjectIcon renders this inline; no image URL or fetch.
          icon: { mode: 'monogram', value: '\u2726', color: 'teal', shape: 'rounded-square' },
        },
      },
    ],
    revision: 'preview-workspace-v1',
    unavailableWorkspace: null,
    unavailableProject: null,
  };
}
