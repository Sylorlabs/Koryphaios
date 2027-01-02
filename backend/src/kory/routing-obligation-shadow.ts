// Inert research prototype. No production resolver imports this module.
// It describes coherence of already supplied candidate evidence; it never
// selects a skill, relaxes a rejection, grants access, or changes task policy.
import { routingRelevantText, routingScopeSpans } from './routing-text';

export type ObligationRole = 'inspect' | 'verify' | 'change' | 'transform' | 'compose' | 'explain';
export type ObligationKind = 'action' | 'constraint' | 'context' | 'held';
export type ShadowStatus =
  'corroborated' | 'distributed-only' | 'uncorroborated' | 'held' | 'prior-rejected' | 'protected';

type NormalizeTokens = (text: string) => readonly string[];

export interface ShadowScope {
  id: string;
  // Offsets in the transformed routing-relevant text, not original input.
  start: number;
  end: number;
  kind: ObligationKind;
  role?: ObligationRole;
}

interface InternalScope extends ShadowScope {
  tokens: readonly string[];
}

export interface ShadowCandidate {
  name: string;
  // Existing matcher/gates have sole authority. The shadow cannot change this.
  priorMatched: boolean;
  protected?: boolean;
  // Explicit capability roles supplied by the reviewer/adapter, not inferred
  // from a package name, hidden test, or permission declaration.
  roles: readonly ObligationRole[];
  broader?: readonly string[];
  proof:
    | { kind: 'example'; specificTerms: readonly string[] }
    | { kind: 'phrase' | 'domain'; phrases: readonly string[] };
}

export interface ShadowWitness {
  scopeId: string;
  kind: ObligationKind;
  role?: ObligationRole;
  evidence: string[];
  meetsThreshold: boolean;
}

export interface ShadowDecision {
  name: string;
  priorMatched: boolean;
  status: ShadowStatus;
  reason: string;
  threshold: number;
  activeScopeIds: string[];
  witnesses: ShadowWitness[];
}

export interface ShadowRelation {
  parent: string;
  child: string;
  status: 'shared-obligation' | 'independent-obligations' | 'mixed-obligations' | 'held';
  sharedScopeIds: string[];
  parentOnlyScopeIds: string[];
  childOnlyScopeIds: string[];
}

export interface ShadowResult {
  // Scope offsets can explain in-memory provenance; never persist user text
  // or copy it into evaluation corpora. No raw prompt text is returned.
  scopes: ShadowScope[];
  graphHeld?: string;
  omittedCandidates: number;
  decisions: ShadowDecision[];
  relations: ShadowRelation[];
}

const MAX_RELEVANT_CHARS = 16_384;
const MAX_SCOPES = 64;
const MAX_CANDIDATES = 256;
const MAX_TERMS = 64;
const MAX_TERM_CHARS = 256;

const HEAD_ROLES: Readonly<Record<string, ObligationRole>> = Object.freeze({
  read: 'inspect',
  review: 'inspect',
  inspect: 'inspect',
  compare: 'inspect',
  research: 'inspect',
  audit: 'verify',
  verify: 'verify',
  validate: 'verify',
  test: 'verify',
  measure: 'verify',
  build: 'change',
  create: 'change',
  implement: 'change',
  design: 'change',
  fix: 'change',
  rename: 'change',
  recolor: 'change',
  reorganize: 'change',
  reformat: 'transform',
  format: 'transform',
  copyedit: 'transform',
  rewrite: 'transform',
  summarize: 'transform',
  translate: 'transform',
  write: 'compose',
  report: 'compose',
  explain: 'explain',
});

const KNOWN_ROLES = new Set<ObligationRole>(Object.values(HEAD_ROLES));
const CONSTRAINT_HEAD =
  /^(?:please\s+)?(?:do\s+not|don['’]t|never|avoid|without|exclude|excluding)\b/iu;
const CLOSED_SUBJECT =
  /\b(?:is|are|was|were|remains?|stays?)\s+(?:already\s+)?(?:fixed|frozen|unchanged|settled|out\s+of\s+scope|not\s+requested|forbidden|excluded)\b/iu;
const INTERNAL_BOUNDARY =
  /\b(?:do\s+not|don['’]t|never|avoid|without|exclude|excluding|while|whereas|although)\b/iu;
// The existing routing scope splitter does not track quoted punctuation or
// contrast words. Refuse provenance on recognized quotation-mark ambiguity before
// relevant-text rewrites. Only apostrophes internal to words are exempt.
const QUOTATION_AMBIGUITY =
  /["`「」『』《》〈〉〝〞〟＂＇]|(?!’)\p{Pi}|(?!’)\p{Pf}|(?<![\p{L}\p{N}])['’]|['’](?![\p{L}\p{N}])/u;

function classifyScope(text: string): Pick<ShadowScope, 'kind' | 'role'> {
  if (CONSTRAINT_HEAD.test(text)) return { kind: 'constraint' };
  const head = /^(?:please\s+)?(?:(?:first|then|also)\s*,?\s+)?([\p{L}]+)\b/iu.exec(text);
  const headWord = head?.[1]?.toLowerCase() ?? '';
  const role = Object.hasOwn(HEAD_ROLES, headWord) ? HEAD_ROLES[headWord] : undefined;
  if (!role) return { kind: CLOSED_SUBJECT.test(text) ? 'constraint' : 'context' };

  // The first prototype never guesses the binding of subordinate constraints
  // or two actions inside a single span. Separate explicit sentence/contrast
  // clauses are supported; a later reviewed parser can expand the grammar.
  const tail = text.slice(head![0].length);
  const coordinated = [...tail.matchAll(/\b(?:and|then|also)\s+([\p{L}]+)\b/giu)].some((match) =>
    Object.hasOwn(HEAD_ROLES, match[1]!.toLowerCase()),
  );
  if (INTERNAL_BOUNDARY.test(tail) || CLOSED_SUBJECT.test(tail) || coordinated) {
    return { kind: 'held' };
  }
  return { kind: 'action', role };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function containsPhrase(tokens: readonly string[], phrase: readonly string[]): boolean {
  if (phrase.length === 0 || phrase.length > tokens.length) return false;
  return tokens.some(
    (_, start) =>
      start + phrase.length <= tokens.length &&
      phrase.every((word, index) => tokens[start + index] === word),
  );
}

function emptyDecision(
  candidate: ShadowCandidate,
  status: ShadowStatus,
  reason: string,
): ShadowDecision {
  return {
    name: candidate.name,
    priorMatched: candidate.priorMatched,
    status,
    reason,
    threshold: 0,
    activeScopeIds: [],
    witnesses: [],
  };
}

function describeCandidate(
  candidate: ShadowCandidate,
  scopes: readonly InternalScope[],
  normalize: NormalizeTokens,
): ShadowDecision {
  if (!candidate.priorMatched) {
    return emptyDecision(candidate, 'prior-rejected', 'Existing decision rejected; never promoted');
  }
  if (candidate.protected) {
    return emptyDecision(
      candidate,
      'protected',
      'Explicit/core selection outside shadow arbitration',
    );
  }
  if (
    !candidate.roles.length ||
    candidate.roles.length > KNOWN_ROLES.size ||
    candidate.roles.some((role) => !KNOWN_ROLES.has(role))
  ) {
    return emptyDecision(candidate, 'held', 'No reviewed responsibility-role proof');
  }

  const proof = candidate.proof;
  const raw = proof.kind === 'example' ? proof.specificTerms : proof.phrases;
  if (
    !raw.length ||
    raw.length > MAX_TERMS ||
    raw.some((term) => !term || term.length > MAX_TERM_CHARS)
  ) {
    return emptyDecision(candidate, 'held', 'Missing or unbounded authored evidence');
  }
  const phrases = raw.map(normalize);
  if (
    phrases.some((parts) => !parts.length || parts.length > MAX_TERMS) ||
    (proof.kind === 'example' && phrases.some((parts) => parts.length !== 1))
  ) {
    return emptyDecision(candidate, 'held', 'Evidence could not be normalized coherently');
  }
  const terms = unique(phrases.map((parts) => parts.join(' ')));
  // The caller supplies the existing filtered *specific* example terms.
  // Preserve the current 60% minimum and minimum of one exactly.
  const threshold = proof.kind === 'example' ? Math.max(1, Math.ceil(terms.length * 0.6)) : 1;
  const witnesses = scopes.flatMap((scope): ShadowWitness[] => {
    const evidence = terms.filter((term) => containsPhrase(scope.tokens, term.split(' ')));
    if (!evidence.length) return [];
    return [
      {
        scopeId: scope.id,
        kind: scope.kind,
        role: scope.role,
        evidence,
        meetsThreshold: evidence.length >= threshold,
      },
    ];
  });

  const active = witnesses.filter((witness) => witness.kind === 'action');
  const coherent = active.filter((witness) => witness.meetsThreshold);
  const compatible = coherent.filter(
    (witness) => witness.role !== undefined && candidate.roles.includes(witness.role),
  );
  // A partial constraint/compound intersection can govern a positive duty
  // even below the example admission threshold. Do not assume unrelated
  // objects or independent binding from token overlap alone.
  const constrained = witnesses.some(
    (witness) => witness.kind === 'constraint' || witness.kind === 'held',
  );
  const contextual = witnesses.some(
    (witness) => witness.meetsThreshold && witness.kind === 'context',
  );
  const distributed = unique(active.flatMap((witness) => witness.evidence)).length >= threshold;

  let status: ShadowStatus;
  let reason: string;
  let activeScopeIds: string[] = [];
  if (constrained) {
    // Includes conflicting positive/negative spans. Do not resolve correction
    // precedence differently from the existing matcher in this prototype.
    status = 'held';
    reason = 'Evidence intersects a constraint or unbound compound scope';
  } else if (compatible.length) {
    status = 'corroborated';
    reason =
      'Existing candidate has coherent positive evidence in a compatible explicit obligation';
    activeScopeIds = compatible.map((witness) => witness.scopeId);
  } else if (coherent.length) {
    status = 'held';
    reason = 'Coherent subject evidence lacks the reviewed responsibility role';
  } else if (proof.kind === 'example' && distributed) {
    status = 'distributed-only';
    reason = 'Existing example threshold can be reached only across separate duties';
  } else if (contextual) {
    status = 'held';
    reason = 'Evidence belongs to contextual text, not an explicit active obligation';
  } else {
    status = 'uncorroborated';
    reason = 'No coherent bounded active proof; existing decision preserved';
  }
  return {
    name: candidate.name,
    priorMatched: candidate.priorMatched,
    status,
    reason,
    threshold,
    activeScopeIds,
    witnesses,
  };
}

function describeRelations(
  candidates: readonly ShadowCandidate[],
  decisions: readonly ShadowDecision[],
): ShadowRelation[] {
  const byName = new Map(decisions.map((decision) => [decision.name, decision]));
  const result: ShadowRelation[] = [];
  for (const child of candidates) {
    const childDecision = byName.get(child.name);
    for (const parentName of unique(child.broader ?? [])) {
      const parent = byName.get(parentName);
      if (!parent || !childDecision || parentName === child.name) continue;
      let status: ShadowRelation['status'] = 'held';
      let sharedScopeIds: string[] = [];
      let parentOnlyScopeIds: string[] = [];
      let childOnlyScopeIds: string[] = [];
      if (parent.status === 'corroborated' && childDecision.status === 'corroborated') {
        sharedScopeIds = parent.activeScopeIds.filter((id) =>
          childDecision.activeScopeIds.includes(id),
        );
        parentOnlyScopeIds = parent.activeScopeIds.filter(
          (id) => !childDecision.activeScopeIds.includes(id),
        );
        childOnlyScopeIds = childDecision.activeScopeIds.filter(
          (id) => !parent.activeScopeIds.includes(id),
        );
        status =
          sharedScopeIds.length === 0
            ? 'independent-obligations'
            : parentOnlyScopeIds.length || childOnlyScopeIds.length
              ? 'mixed-obligations'
              : 'shared-obligation';
      }
      result.push({
        parent: parentName,
        child: child.name,
        status,
        sharedScopeIds,
        parentOnlyScopeIds,
        childOnlyScopeIds,
      });
    }
  }
  return result;
}

/** Source research only: accepts a prior decision and renders inert provenance. */
export function inspectRoutingObligations(
  prompt: string,
  candidates: readonly ShadowCandidate[],
  normalize: NormalizeTokens,
): ShadowResult {
  if (
    candidates.length > MAX_CANDIDATES ||
    candidates.some(
      (candidate) =>
        !candidate.name ||
        candidate.name.length > MAX_TERM_CHARS ||
        (candidate.broader?.length ?? 0) > MAX_TERMS ||
        candidate.broader?.some((name) => !name || name.length > MAX_TERM_CHARS),
    ) ||
    new Set(candidates.map((candidate) => candidate.name)).size !== candidates.length
  ) {
    return {
      scopes: [],
      graphHeld: 'Candidate input is duplicated or unbounded',
      omittedCandidates: candidates.length,
      decisions: [],
      relations: [],
    };
  }
  const held = (reason: string): ShadowResult => ({
    scopes: [],
    graphHeld: reason,
    omittedCandidates: 0,
    decisions: candidates.map((candidate) =>
      emptyDecision(
        candidate,
        !candidate.priorMatched ? 'prior-rejected' : candidate.protected ? 'protected' : 'held',
        reason,
      ),
    ),
    relations: [],
  });
  if (prompt.length > MAX_RELEVANT_CHARS) return held('Prompt exceeds shadow evidence bound');
  if (QUOTATION_AMBIGUITY.test(prompt)) {
    return held('Quotation boundaries are unresolved by the shadow scope splitter');
  }
  const relevant = routingRelevantText(prompt);
  if (QUOTATION_AMBIGUITY.test(relevant)) {
    return held('Quotation boundaries are unresolved by the shadow scope splitter');
  }
  const spans = routingScopeSpans(relevant);
  if (spans.length > MAX_SCOPES) return held('Too many scopes for bounded shadow evidence');
  const scopes: InternalScope[] = spans.map((span, index) => ({
    id: 's' + index,
    start: span.start,
    end: span.end,
    ...classifyScope(span.text),
    tokens: normalize(span.text),
  }));
  const decisions = candidates.map((candidate) => describeCandidate(candidate, scopes, normalize));
  return {
    scopes: scopes.map(({ id, start, end, kind, role }) => ({ id, start, end, kind, role })),
    omittedCandidates: 0,
    decisions,
    relations: describeRelations(candidates, decisions),
  };
}
