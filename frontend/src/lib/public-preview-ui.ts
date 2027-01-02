import type { IdentityTarget } from '$lib/stores/sidebar-identity.svelte';

// Fixed fictional sample IDs. This never discovers or connects to machines.
const sampleSessions = new Set(['pv-chart', 'pv-plan', 'pv-models']);
export function isSampleWorkspace(
  projectPath: string | null | undefined,
  sessionId: string,
): boolean {
  return projectPath === '/demo/Northstar' && sampleSessions.has(sessionId);
}

// These kinds use local sample-only panels. File pickers, simulators and real
// desktop/browser/device/agent actions remain unavailable.
const sampleViews = new Set([
  'chat',
  'terminal',
  'notes',
  'changes',
  'schedules',
  'browser',
  'window',
  'plan',
]);
export function isSampleWorkspaceView(kind: string): boolean {
  return sampleViews.has(kind);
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
