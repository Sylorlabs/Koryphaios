// Research-only ordinary fixture. No resolver or provider imports this file.
// Compare the real current resolver against already reviewed inert provenance,
// never substitute a shadow verdict for the selected manifest.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTaskContract } from '../prompts';
import { inspectRoutingObligations, type ShadowCandidate } from '../routing-obligation-shadow';
import { routingRelevantText } from '../routing-text';
import {
  evaluateSkillTrigger,
  explicitSkillPinsFromPrompt,
  listSkills,
  normalizeSkillTokens,
  resolveSkills,
  type SkillResolverResult,
  type SkillRevision,
} from '../skills';

const PARENT = 'obligation-probe-logbook';
const CHILD = 'obligation-probe-seed-tray';
const SIBLING = 'obligation-probe-watering-schedule';
const GUIDANCE = 'Describe the requested garden record. Do not modify unrelated records.';
let root: string;
let previousHome: string | undefined;
let revisions: SkillRevision[];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'kory-real-obligation-observer-'));
  previousHome = process.env.KORYPHAIOS_SKILLS_HOME;
  process.env.KORYPHAIOS_SKILLS_HOME = join(root, 'personal');
  revisions = listSkills(root);
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.KORYPHAIOS_SKILLS_HOME;
  else process.env.KORYPHAIOS_SKILLS_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

// Real existing normalized-token semantics, with an explicit bounded internal
// seam. No replacement normalizer, provider, or user-provided callback.
function boundedNormalize(text: string): string[] {
  if (text.length > 16_384) throw new Error('Shadow text bound');
  const tokens = normalizeSkillTokens(text);
  if (
    !Array.isArray(tokens) ||
    tokens.length > 4_096 ||
    tokens.some((token) => typeof token !== 'string' || !token.length || token.length > 256)
  ) {
    throw new Error('Shadow normalized token bound');
  }
  if (tokens.reduce((count, token) => count + token.length, 0) > 32_768)
    throw new Error('Shadow normalized size bound');
  return tokens;
}

function probe(
  name: string,
  activation: string,
  broader: string[] = [],
  excludes: string[] = [],
): SkillRevision {
  const base = revisions.find((skill) => skill.name === 'task-routing')!;
  const hash = createHash('sha256')
    .update(JSON.stringify([name, activation, broader, excludes]))
    .digest('hex');
  return {
    name,
    description: 'Synthetic ordinary garden record routing probe',
    source: 'personal',
    state: 'active',
    path: join(root, 'synthetic', name, 'SKILL.md'),
    storageVersion: base.storageVersion,
    document: { ...base.document },
    sourceContent: GUIDANCE,
    coreInstructions: GUIDANCE,
    content: GUIDANCE,
    instructions: GUIDANCE,
    hash,
    metadata: {
      version: '1.0.0',
      baseVersion: '1.0.0',
      baseHash: hash,
      domains: [],
      targetMedia: ['any'],
      shouldTrigger: [],
      shouldNotTrigger: [],
      evidence: [],
      contextBudget: 3_000,
      sourceScope: 'local-only',
      ...(broader.length ? { parent: broader[0] } : {}),
      broader,
      facets: [],
      depth: broader.length ? 1 : 0,
      requires: [],
      conflicts: [],
      activation: [activation],
      excludes,
      invocationMode: 'model-invoked',
      pathScopes: [],
    },
    validation: { valid: true, errors: [], warnings: [], ignoredAuthorityClaims: [] },
  };
}

interface FixtureOptions {
  sibling?: boolean;
  parentExcluded?: boolean;
  pins?: string[];
  remove?: string[];
  agentBlocked?: string[];
  previewBlocked?: string[];
}
type Contract = ReturnType<typeof createTaskContract>;
type Disposition = 'retain-inherited' | 'review-independent-parent' | 'held' | 'existing-authority';
interface Observation {
  disposition: Disposition;
  actualParentDirect: boolean | null;
  observedChildren: number;
  parentOnlyScopes: number;
}

function observe(
  prompt: string,
  contract: Contract,
  result: SkillResolverResult,
  probes: readonly SkillRevision[],
  options: FixtureOptions,
): Observation {
  const parent = result.selected.find((row) => row.skill.name === PARENT);
  const children = result.selected.filter(
    (row) => row.directSelection === true && row.skill.metadata.broader.includes(PARENT),
  );
  const snapshot = {
    actualParentDirect: parent?.directSelection ?? null,
    observedChildren: children.length,
    parentOnlyScopes: 0,
  };
  const stop = (disposition: Disposition): Observation => ({ ...snapshot, disposition });
  if (prompt.length > 16_384 || probes.length > 3 || result.selected.length > 256)
    return stop('held');
  // Explicit user decisions or current resolver failure are not arbitration
  // inputs. A denied dependency may still be a minimal hierarchy stub.
  if (
    [
      ...(options.pins ?? []),
      ...(options.remove ?? []),
      ...(options.agentBlocked ?? []),
      ...(options.previewBlocked ?? []),
      ...explicitSkillPinsFromPrompt(
        prompt,
        probes.map((skill) => skill.name),
      ),
    ].some((name) => probes.some((skill) => skill.name === name))
  ) {
    return stop('existing-authority');
  }
  if (result.blocked || !parent || parent.directSelection !== false || children.length === 0)
    return stop('existing-authority');
  if (
    !children.some((row) => parent.reason === 'Broader concept of ' + row.skill.name) ||
    [parent, ...children].some(
      (row) =>
        !probes.includes(row.skill) ||
        row.skill.state !== 'active' ||
        !row.skill.validation.valid ||
        row.skill.metadata.invocationMode !== 'model-invoked' ||
        row.skill.metadata.activation.length !== 1,
    )
  ) {
    return stop('held');
  }
  try {
    const parentPhrase = parent.skill.metadata.activation[0]!;
    const parentTokens = boundedNormalize(parentPhrase);
    if (parentTokens.length !== 1) return stop('held');
    const candidates: ShadowCandidate[] = [];
    for (const row of [parent, ...children]) {
      // Same current contract and collected evidence, exact synthetic revisions.
      // Existing activation decisions supply observational proof; no rerun of
      // previewAdmission, no hidden examples, no provider or policy changes.
      const decision = evaluateSkillTrigger(
        row.skill,
        prompt,
        contract,
        undefined,
        result.evidence,
      );
      const phrase = row.skill.metadata.activation[0]!;
      if (
        !decision.matched ||
        decision.evidenceUsed.length !== 1 ||
        decision.evidenceUsed[0] !== 'trigger:' + phrase ||
        (row !== parent && decision.reason !== row.reason)
      ) {
        return stop('held');
      }
      candidates.push({
        name: row.skill.name,
        priorMatched: decision.matched,
        roles: ['compose'], // explicit synthetic reviewed responsibility, not inferred from name
        broader: [...row.skill.metadata.broader],
        proof: { kind: 'phrase', phrases: [phrase] },
      });
    }
    const graph = inspectRoutingObligations(prompt, candidates, boundedNormalize);
    if (
      graph.graphHeld ||
      graph.omittedCandidates !== 0 ||
      graph.decisions.length !== candidates.length ||
      graph.decisions.some(
        (decision) => decision.status !== 'corroborated' || decision.activeScopeIds.length === 0,
      )
    ) {
      return stop('held');
    }
    const parentDecision = graph.decisions.find((decision) => decision.name === PARENT)!;
    const childCoverage = new Set(
      graph.decisions
        .filter((decision) => decision.name !== PARENT)
        .flatMap((decision) => decision.activeScopeIds),
    );
    const parentOnly = parentDecision.activeScopeIds.filter(
      (scopeId) => !childCoverage.has(scopeId),
    );
    if (!parentOnly.length) return stop('retain-inherited');

    // A separate sentence alone is not independent object ownership. The first
    // candidate proof requires an explicit separate parent target, in a real
    // active parent-only span uncovered by ANY observed direct child.
    const relevant = routingRelevantText(prompt);
    const distinct = parentOnly.some((scopeId) => {
      const scope = graph.scopes.find((item) => item.id === scopeId);
      if (
        !scope ||
        scope.kind !== 'action' ||
        !Number.isInteger(scope.start) ||
        !Number.isInteger(scope.end) ||
        scope.start < 0 ||
        scope.end <= scope.start ||
        scope.end > relevant.length
      ) {
        return false;
      }
      const tokens = boundedNormalize(relevant.slice(scope.start, scope.end));
      return tokens.some(
        (token, index) => token === 'separate' && tokens[index + 1] === parentTokens[0],
      );
    });
    return {
      ...snapshot,
      parentOnlyScopes: parentOnly.length,
      disposition: distinct ? 'review-independent-parent' : 'held',
    };
  } catch {
    // An unproven shadow never changes an existing selection or rejection.
    return stop('held');
  }
}

function run(prompt: string, options: FixtureOptions = {}) {
  const parent = probe(PARENT, 'logbook', [], options.parentExcluded ? ['soil storage'] : []);
  const child = probe(CHILD, 'seed tray', [PARENT]);
  const probes = [
    parent,
    child,
    ...(options.sibling ? [probe(SIBLING, 'watering schedule', [PARENT])] : []),
  ];
  const contract = createTaskContract(prompt);
  const result = resolveSkills(root, prompt, contract, {
    skillRevisions: [...revisions, ...probes],
    contextBudget: 100_000,
    pins: options.pins,
    remove: options.remove,
    agentBlocked: options.agentBlocked,
    // Synthetic ordinary negative control; not official preview qualification.
    previewAdmission: (skill) =>
      options.previewBlocked?.includes(skill.name) ? 'Synthetic unavailable evidence' : undefined,
  });
  // The ordinary result can contain authored guidance. Compare an in-memory
  // digest rather than emitting prompt text in a failed assertion.
  const fingerprint = () => createHash('sha256').update(JSON.stringify(result)).digest('hex');
  const before = fingerprint();
  const observation = observe(prompt, contract, result, probes, options);
  expect(fingerprint()).toBe(before);
  const actual = result.selected.find((row) => row.skill.name === PARENT);
  return { observation, result, actual };
}

function inherited(
  prompt: string,
  disposition: Disposition,
  parentOnlyScopes: number,
  options: FixtureOptions = {},
) {
  const { observation, result, actual } = run(prompt, options);
  expect(result.blocked).toBe(false);
  expect(actual?.directSelection).toBe(false);
  expect(result.selected.find((row) => row.skill.name === CHILD)?.directSelection).toBe(true);
  if (options.sibling)
    expect(result.selected.find((row) => row.skill.name === SIBLING)?.directSelection).toBe(true);
  expect(observation).toEqual({
    disposition,
    actualParentDirect: false,
    observedChildren: options.sibling ? 2 : 1,
    parentOnlyScopes,
  });
}

describe('real resolver vs inert parent obligation evidence', () => {
  test('normalizer uses actual token semantics and refuses oversized tokens', () => {
    const text = 'Rendered installations and gardens';
    expect(boundedNormalize(text)).toEqual(normalizeSkillTokens(text));
    expect(() => boundedNormalize('a'.repeat(257))).toThrow('Shadow normalized token bound');
  });

  test('same requested object remains inherited', () => {
    inherited('Write a seed tray logbook.', 'retain-inherited', 0);
  });

  test('separate explicit parent obligation is a review candidate, never delivered by shadow', () => {
    inherited(
      'Write a seed tray entry. Write a separate logbook about soil storage.',
      'review-independent-parent',
      1,
    );
    inherited(
      'Write a seed tray logbook. Write a separate logbook about soil storage.',
      'review-independent-parent',
      1,
    );
  });

  test('separate sentence without explicit object distinction is held', () => {
    inherited('Write a seed tray entry. Write the logbook.', 'held', 1);
  });

  test('all children cover their own duties before claiming an independent parent', () => {
    inherited(
      'Write a seed tray entry. Write a watering schedule logbook.',
      'retain-inherited',
      0,
      { sibling: true },
    );
    inherited(
      'Write a seed tray entry. Write a watering schedule entry. Write a separate logbook about soil storage.',
      'review-independent-parent',
      1,
      { sibling: true },
    );
  });

  test('quoted boundaries and absent local parent proof remain held', () => {
    inherited('Write a seed tray entry. Write a separate logbook about "soil storage".', 'held', 0);
    inherited('Write a seed tray entry. Write a separate logbook about soil storage.', 'held', 0, {
      parentExcluded: true,
    });
  });

  test('pin, explicit remove, agent block and preview refusal retain actual authority', () => {
    const prompt = 'Write a seed tray entry. Write a separate logbook about soil storage.';
    const pinned = run(prompt, { pins: [PARENT] });
    expect(pinned.actual?.directSelection).toBe(true);
    expect(pinned.observation.disposition).toBe('existing-authority');
    const removed = run(prompt, { remove: [PARENT] });
    expect(removed.actual).toBeUndefined();
    expect(removed.result.blocked).toBe(true);
    expect(removed.result.selected.find((row) => row.skill.name === CHILD)?.directSelection).toBe(
      true,
    );
    expect(removed.result.hierarchyErrors).toContain(
      `Mandatory skill ${CHILD} depends on removed skill ${PARENT}`,
    );
    expect(removed.observation.disposition).toBe('existing-authority');
    const blocked = run(prompt, { agentBlocked: [PARENT] });
    expect(blocked.result.blocked).toBe(false);
    expect(blocked.actual?.directSelection).toBe(false);
    expect(blocked.actual?.representation).toBe('minimal');
    expect(blocked.result.selected.find((row) => row.skill.name === CHILD)?.directSelection).toBe(
      true,
    );
    expect(blocked.result.warnings).toContain(
      `Agent-blocked skills appear only as minimal hierarchy dependency stubs: ${PARENT}`,
    );
    expect(blocked.observation.disposition).toBe('existing-authority');
    const denied = run(prompt, { previewBlocked: [PARENT] });
    expect(denied.actual).toBeUndefined();
    expect(denied.result.selected.some((row) => row.skill.name === CHILD)).toBe(false);
    expect(denied.observation.disposition).toBe('existing-authority');
  });
});
