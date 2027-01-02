/**
 * Resolve the Critic a manager named against the enabled `provider:model`
 * routes. People say "fable" or "claude-fable-5-1", not the full route key, so a
 * name that identifies exactly one route is accepted; anything else returns the
 * nearest routes instead of the whole catalog.
 */
export function matchCriticModel(
  wanted: string,
  enabled: readonly string[],
): { model?: string; suggestions: string[] } {
  const normal = (value: string) => value.toLowerCase().replace(/[\s_.]+/g, '-');
  const query = normal(wanted.trim());
  const modelOf = (route: string) => route.slice(route.indexOf(':') + 1);
  const exact = enabled.find((route) => normal(route) === query);
  if (exact) return { model: exact, suggestions: [] };
  const named = enabled.filter((route) => normal(modelOf(route)) === query);
  if (named.length === 1) return { model: named[0], suggestions: [] };
  if (named.length > 1) return { suggestions: named.slice(0, 8) };
  const words = query.split(/[-:/]+/).filter(Boolean);
  const partial = enabled.filter((route) => words.every((word) => normal(route).includes(word)));
  if (partial.length === 1) return { model: partial[0], suggestions: [] };
  return { suggestions: partial.slice(0, 8) };
}
