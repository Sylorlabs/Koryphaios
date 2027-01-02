import type { IdentityTarget } from '$lib/stores/sidebar-identity.svelte';

// Fixed fictional sample IDs. This never discovers or connects to machines.
const sampleSessions = new Set(['pv-chart', 'pv-plan', 'pv-models']);
export function isSampleWorkspace(projectPath: string | null | undefined, sessionId: string): boolean {
  return projectPath === '/demo/Northstar' && sampleSessions.has(sessionId);
}

// Only the existing in-memory plan/checklist surface is exposed as a workspace
// tab in the public preview. Desktop file, process, browser and agent actions
// remain unavailable.
export function isSampleWorkspaceView(kind: string): boolean {
  return kind === 'plan';
}

export function sampleMachine(kind: 'local' | 'linked'): IdentityTarget {
  const name = kind === 'local' ? 'Local Mac (example)' : 'Linux workstation (example)';
  const key = 'preview-machine:' + kind;
  return {
    key,
    kind: 'machine',
    name,
    description: 'Fictional preview machine; no device connection',
    iconId: kind === 'local' ? 'macos' : 'ubuntu',
    identity: { id: key, name, icon: { mode: 'automatic' } },
  };
}
