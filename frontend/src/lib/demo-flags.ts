// Demo variant detection. Kept dependency-free so both the API layer and the
// demo seeding module can import it without creating store import cycles.
//
// Public preview build (koryphaios.com): VITE_KORY_PUBLIC_PREVIEW=1 makes the
// build ALWAYS restricted. Query parameters, hashes and deep links are ignored
// as mode selectors. `?demo=full` and `?demo=1` cannot widen it.
//
// Internal development builds (not public):
//   ?demo=1     → 'guided' — scripted example loop.
//   ?demo=full  → 'full'   — in-memory workspace shim for local testing.
//   (no param)  → 'off'
//
// The variants are separate on purpose: a public build never returns 'full',
// and the allowlist lives at the API transport, not in hidden buttons.

import { browser } from '$app/environment';

export type DemoVariant = 'off' | 'guided' | 'full' | 'preview';

export const isPublicPreviewBuild = import.meta.env.VITE_KORY_PUBLIC_PREVIEW === '1';

function detectVariant(): DemoVariant {
  if (isPublicPreviewBuild) return 'preview';
  if (!browser) return 'off';
  const param = new URLSearchParams(location.search).get('demo');
  if (param === 'full') return 'full';
  if (param !== null) return 'guided';
  if (location.hash.includes('demo=full')) return 'full';
  if (location.hash.includes('demo')) return 'guided';
  return 'off';
}

export const demoVariant: DemoVariant = detectVariant();
export const isDemoMode = demoVariant !== 'off';
export const isGuidedDemo = demoVariant === 'guided';
export const isFullDemo = demoVariant === 'full';
export const isPublicPreview = demoVariant === 'preview';

// Public preview: the sample model catalog uses current models. The primary
// model is GPT-6.2 Sol on Codex CLI at high reasoning.
export const PUBLIC_PREVIEW_MODEL = 'codex:gpt-6.2-sol';
export const PUBLIC_PREVIEW_REASONING = 'high';
export const PUBLIC_PREVIEW_NOTICE = 'The public preview shows one scripted example.';
