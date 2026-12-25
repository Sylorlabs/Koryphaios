/**
 * Tolerant model-ID matching shared by frontend catalogs and backend pricing.
 *
 * Model IDs arrive with noisy decorations that do not change identity:
 * - a leading provider namespace (`openai/gpt-5`) — and sometimes a provider
 *   name buried further in (`x/openai/gpt-5`, `gpt-5/openai`)
 * - route qualifiers (`:free`, `:beta`), including OpenRouter `:free`/`-free`
 * - separators: dots, dashes, underscores, slashes and colons are equivalent
 *
 * Matching is an exact-tag multiset comparison (order-independent, no
 * position/proximity heuristics): two IDs match only when their cleaned tag
 * sets are identical. Stripping known provider names makes `openai/gpt-5`,
 * `gpt-5` and `gpt.5` all resolve to the same catalog entry, while genuinely
 * different models (different tags) never collide.
 */

/**
 * Tokens dropped anywhere in the ID. Only `free` qualifies: it is a pricing
 * route (`:free`, `-free`), never part of a model's identity. Other route
 * qualifiers (`:beta`, `:latest`) are already stripped with the colon suffix
 * below, so a model literally named e.g. `chat-4` keeps its tags.
 */
const QUALIFIER_TAGS = new Set(['free']);
function cleanTags(modelId: string): string[] {
  if (!modelId) return [];
  let id = modelId.trim().toLowerCase();
  // Drop a leading `~` (OpenRouter "author" marker).
  id = id.replace(/^~/, '');
  // Strip only the `:free` pricing route (`gpt-5:free`). Other colon
  // qualifiers carry meaning — OpenRouter `:batch` is a distinct pricing
  // tier — so they stay part of the signature. (`-free` is dropped with the
  // `free` tag below.)
  id = id.replace(/:free(?=\/|$)/g, '');
  // Strip a trailing date/version pin that providers append inconsistently.
  id = id.replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/-\d{8}$/, '');
  const tags = id.split(/[^a-z0-9]+/).filter(Boolean);
  // Dedupe: `deepseek/deepseek-chat` and `deepseek-chat` carry the same tags.
  return [...new Set(tags.filter((t) => !QUALIFIER_TAGS.has(t)))];
}

/** Canonical, order-independent signature for a model ID. */
export function modelIdSignature(modelId: string): string {
  return cleanTags(modelId).sort().join('|');
}

/**
 * Signature plus the ID with every provider-namespace segment removed, for
 * catalogs that key entries by their bare model slug.
 */
export function modelIdBareSignature(modelId: string, providerNames: Iterable<string> = []): string {
  const providers = new Set(
    [...providerNames].map((p) => p.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join('')),
  );
  const tags = cleanTags(modelId).filter((t) => !providers.has(t));
  return tags.sort().join('|');
}

/**
 * Find the catalog entry that tolerantly matches `modelId`.
 *
 * Order: exact id → alias → signature match (provider segments stripped on
 * both sides). A signature match is accepted only when it is unique, so an
 * ambiguous catalog never guesses.
 */
export function findModelByTolerantId<T extends { id: string; aliases?: string[] }>(
  catalog: readonly T[] | undefined,
  modelId: string | undefined,
  providerNames: Iterable<string> = [],
): T | undefined {
  if (!catalog || !modelId) return undefined;
  const wanted = modelId.trim();
  const exact = catalog.find((m) => m.id === wanted || m.aliases?.includes(wanted));
  if (exact) return exact;
  const sig = modelIdBareSignature(wanted, providerNames);
  if (!sig) return undefined;
  // An entry's leading namespace segment is a provider, not identity: also
  // compare with it dropped, so `claude-sonnet-4.6` finds
  // `anthropic/claude-sonnet-4.6` even without an explicit provider hint.
  const entrySig = (id: string) =>
    modelIdBareSignature(id.split('/').slice(1).join('/'), providerNames);
  const matches = catalog.filter(
    (m) =>
      modelIdBareSignature(m.id, providerNames) === sig ||
      entrySig(m.id) === sig ||
      (m.aliases ?? []).some(
        (a) => modelIdBareSignature(a, providerNames) === sig || entrySig(a) === sig,
      ),
  );
  return matches.length === 1 ? matches[0] : undefined;
}
