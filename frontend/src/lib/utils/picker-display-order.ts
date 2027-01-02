/** Pure ordering of the options presented by one picker.
 *
 * Callers own the preference storage and scope. This module never chooses an
 * option, changes the catalog, or changes a fallback or policy.
 */
export function pickerDisplayOrder<T>(
  items: readonly T[],
  preferred: readonly string[],
  keyOf: (item: T) => string,
): T[] {
  const remaining = new Map(items.map((item) => [keyOf(item), item] as const));
  // An ambiguous identity is not safe to reorder. Preserve the caller's order.
  if (remaining.size !== items.length || remaining.has('')) return [...items];

  const ordered: T[] = [];
  for (const key of preferred) {
    if (!remaining.has(key)) continue;
    ordered.push(remaining.get(key)!);
    remaining.delete(key);
  }
  // Missing/duplicate preference keys are ignored, and newly available
  // options keep their canonical relative order at the end.
  for (const item of remaining.values()) ordered.push(item);
  return ordered;
}

export type PickerDropSide = 'before' | 'after';

/** Return an updated display-only preference, or null for an invalid/no-op move.
 * This checks membership in the supplied list only. The caller must validate the
 * exact picker scope and generation before calling; shared keys do not prove either.
 */
export function movePickerDisplayKey(
  canonicalKeys: readonly string[],
  preferred: readonly string[],
  moved: string,
  anchor: string,
  side: PickerDropSide,
): string[] | null {
  if (
    (side !== 'before' && side !== 'after') ||
    new Set(canonicalKeys).size !== canonicalKeys.length ||
    canonicalKeys.includes('') ||
    moved === anchor ||
    !canonicalKeys.includes(moved) ||
    !canonicalKeys.includes(anchor)
  ) {
    return null;
  }
  const current = pickerDisplayOrder(canonicalKeys, preferred, (key) => key);
  const next = current.filter((key) => key !== moved);
  const index = next.indexOf(anchor) + (side === 'after' ? 1 : 0);
  next.splice(index, 0, moved);
  return next.every((key, i) => key === current[i]) ? null : next;
}
