import {
  defaultComputerRolePermission,
  isImplementedComputerCapability,
  type ComputerCapability,
  type ComputerPermission,
  type ComputerRole,
  type ComputerTier,
  type ComputerUseSettings,
} from '@koryphaios/shared';

/** Independent of tool approval, host/OS grants, target validation and session consent. */
export function decideComputerPermission(
  settings: ComputerUseSettings,
  tier: ComputerTier,
  role: ComputerRole,
  capability: ComputerCapability,
  appId?: string,
): ComputerPermission {
  if (!settings.enabled || !isImplementedComputerCapability(capability)) return 'block';
  const roleRule = settings.byRole?.[role]?.[capability];
  const gates: (ComputerPermission | undefined)[] = [
    settings.byTier?.[tier]?.[capability],
    roleRule === 'inherit' ? defaultComputerRolePermission(tier, role, capability) : roleRule,
  ];
  if (capability !== 'discover') {
    if (!appId?.trim()) return 'block';
    const grants = settings.apps.filter((app) => app.appId === appId);
    // Discovery alone never grants an ambient app, including explicit YOLO.
    if (grants.length !== 1) return 'block';
    gates.push(grants[0].capabilities[capability]);
  }
  if (gates.some((gate) => gate !== 'allow' && gate !== 'ask')) return 'block';
  // Explicit Ask remains authoritative even in YOLO.
  return gates.includes('ask') ? 'ask' : 'allow';
}
