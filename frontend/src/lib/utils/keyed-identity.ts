// Keyed-identity audit helpers. Svelte's keyed {#each} requires a stable,
// unique identity per row: a presentation value (text, timestamp) can repeat
// within one array, and a duplicate key crashes with `each_key_duplicate` and
// silently corrupts every id-indexed lookup upstream of it.

/** Return each key seen more than once in iteration order (deduplicated).
 *  Empty when every key is unique — the common case callers assert. */
export function findDuplicateKeys<T>(items: Iterable<T>, key: (item: T) => string): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) duplicates.add(k);
    else seen.add(k);
  }
  return [...duplicates];
}
