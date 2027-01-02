/** Place saved choices first and leave new choices in the catalog's order. */
export function applyOptionOrder(
  itemsAsKeys: readonly string[],
  savedOrder: readonly string[],
): string[] {
  const remaining = new Set(itemsAsKeys);
  return [...savedOrder.filter((key) => remaining.delete(key)), ...remaining];
}

/** Reorder the visible choices without forgetting choices that are unavailable. */
export function mergeOptionOrder(
  savedOrder: readonly string[],
  visibleOrder: readonly string[],
): string[] {
  const visible = new Set(visibleOrder);
  const reordered = [...visible];
  let next = 0;
  const merged = [...new Set(savedOrder)].map((key) =>
    visible.has(key) ? reordered[next++] : key,
  );
  return [...merged, ...reordered.slice(next)];
}
