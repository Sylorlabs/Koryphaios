/** Role guidance is separate from model-access pools. Existing saved keys
 * remain authoritative and are never rewritten merely by reading settings. */
export const ROLE_GUIDANCE_ROLES = [
  'manager',
  'general',
  'ui',
  'backend',
  'critic',
  'review',
  'test',
] as const;
export type RoleGuidanceRole = (typeof ROLE_GUIDANCE_ROLES)[number];

export const ROLE_GUIDANCE_LABELS: Record<RoleGuidanceRole, string> = {
  manager: 'Manager',
  general: 'General worker',
  ui: 'Frontend worker',
  backend: 'Backend worker',
  critic: 'Critic',
  review: 'Review worker',
  test: 'Testing worker',
};

export function roleGuidanceSource(
  notes: Record<string, string> | null | undefined,
  role: RoleGuidanceRole,
): { text: string; key: string; inherited: boolean } {
  const source = notes ?? {};
  if (Object.hasOwn(source, role) && typeof source[role] === 'string') {
    return { text: source[role], key: role, inherited: false };
  }
  // The older UI saved frontend as ui, some configs used frontend directly;
  // review was the pre-role critic/review guidance category.
  const legacy = role === 'ui' ? 'frontend' : role === 'critic' ? 'review' : undefined;
  if (legacy && Object.hasOwn(source, legacy) && typeof source[legacy] === 'string') {
    return { text: source[legacy], key: legacy, inherited: true };
  }
  return { text: '', key: role, inherited: false };
}

export function roleGuidanceText(
  notes: Record<string, string> | null | undefined,
  role: RoleGuidanceRole,
): string {
  return roleGuidanceSource(notes, role).text;
}

/** Worker domain aliases are not shared guidance. Review/test keep their
 * existing specialized guidance; a critic-domain worker is relevant review work. */
export function workerGuidanceRole(domain: string): RoleGuidanceRole {
  if (domain === 'frontend' || domain === 'ui') return 'ui';
  if (domain === 'backend' || domain === 'review' || domain === 'test' || domain === 'critic')
    return domain;
  return 'general';
}
