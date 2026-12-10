// Keep variant detection dependency-free apart from the environment signal.
// The demo seed and API shim both use this boundary, with no store import cycle.
//
//   ?demo=1     → guided, a scripted example.
//   ?demo=full  → interactive, with the same in-memory API and simulated agents.
//   (no param)  → guided in the public export, off in a normal app build.

import { browser } from '$app/environment';

export type DemoVariant = 'off' | 'guided' | 'full';

export function detectDemoVariant(search: string, hash: string, publicDemo: boolean): DemoVariant {
  const param = new URLSearchParams(search).get('demo');
  if (param === 'full') return 'full';
  if (param !== null) return 'guided';
  if (hash.includes('demo=full')) return 'full';
  if (hash.includes('demo')) return 'guided';
  return publicDemo ? 'guided' : 'off';
}

const publicDemo = import.meta.env.VITE_KORYPHAIOS_PUBLIC_DEMO === '1';
export const demoVariant = detectDemoVariant(
  browser ? location.search : '',
  browser ? location.hash : '',
  publicDemo,
);
export const isDemoMode = demoVariant !== 'off';
export const isGuidedDemo = demoVariant === 'guided';
export const isFullDemo = demoVariant === 'full';
