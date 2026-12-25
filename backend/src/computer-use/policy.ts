import type {
  ComputerCapability,
  ComputerPermission,
  ComputerRole,
  ComputerTier,
  ComputerUseSettings,
} from '@koryphaios/shared';

// Permission settings, rather than a hidden Plan/Critic override, determine
// whether an action is allowed or asks. Explicit role/app blocks still win.
const READ_ONLY = new Set<ComputerCapability>(['discover', 'observe']);
const IMPLEMENTED = new Set<ComputerCapability>([
  'discover',
  'observe',
  'interact',
  'manageWindows',
]);

/** Independent of generic tool allowlists, sub-agent auto approval, and YOLO. */
export function decideComputerPermission(
  settings: ComputerUseSettings,
  tier: ComputerTier,
  role: ComputerRole,
  capability: ComputerCapability,
  appId?: string,
): ComputerPermission {
  if (!settings.enabled || !IMPLEMENTED.has(capability)) return 'block';
  const gates: (ComputerPermission | undefined)[] = [
    settings.byTier?.[tier]?.[capability],
    settings.byRole?.[role]?.[capability],
  ];
  if (capability !== 'discover') {
    // Every non-discover capability needs an identified app target — a
    // blank appId is never a valid authorization target, in any tier.
    if (!appId?.trim()) return 'block';
    const grants = settings.apps.filter((app) => app.appId === appId);
    // Duplicate rows are ambiguous authorization state: block in every
    // tier rather than picking one arbitrarily.
    if (grants.length > 1) return 'block';
    if (grants.length === 1) {
      gates.push(grants[0].capabilities[capability]);
    } else if (tier !== 'yolo') {
      // Non-YOLO tiers require an exact per-app grant row (revoking the
      // row revokes access). YOLO is the standing zero-prompt
      // authorization: tier/role gates decide, but an explicit per-app
      // block (a row present with 'block') still wins via the gates check.
      return 'block';
    }
  }
  if (gates.some((gate) => gate !== 'allow' && gate !== 'ask')) return 'block';
  // YOLO is explicitly zero-prompt for Kory approvals. It does not override
  // explicit blocks, disabled authority, invalid targets, or OS capability
  // failures, which are execution failures rather than approval guardrails.
  if (tier === 'yolo') return 'allow';
  return gates.includes('ask') ? 'ask' : 'allow';
}
