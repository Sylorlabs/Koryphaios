import { randomUUID } from 'node:crypto';
import type { ComputerUseSettings } from '@koryphaios/shared';

// Computer-use authority flows through the permission preset system (yolo,
// guarded, edits, ask, custom). The preset already requires explicit human
// configuration and is enforced per-action by decideComputerPermission().
// The separate admission gate is removed: computerUse.enabled in workspace
// settings and the permission tier together govern access.

let revision = randomUUID();
export function computerAuthorityRevision(): string {
  return revision;
}

// Admission and revocation are retained as no-ops for compatibility with
// existing callers (settings UI, tests). They no longer gate access.
export function admitComputerPolicy(_root: string, _policy: ComputerUseSettings): void {
  revision = randomUUID();
}
export function revokeComputerAuthority(): void {
  revision = randomUUID();
}

// Returns the policy unchanged. Permission enforcement happens per-action
// via the preset tier (permissionMode) and role-based capability checks.
export function effectiveComputerPolicy(
  _root: string,
  policy: ComputerUseSettings,
): ComputerUseSettings {
  return policy;
}
