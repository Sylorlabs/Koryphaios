// Inert ordinary research fixture. No production resolver imports this file.
// Whole authored contracts, not sentence-level guesses, bind reviewed objects.
// The possible new ownership annotation never changes actual current selection.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTaskContract } from '../prompts';
import {
  evaluateSkillTrigger,
  listSkills,
  normalizeSkillTokens,
  resolveSkills,
  V1_SKILL_PACKAGE_CATALOG,
  type SkillResolverResult,
  type SkillRevision,
} from '../skills';

type Role = 'inspect' | 'verify' | 'compose';
interface ReviewedSource {
  readonly name: string;
  readonly version: string;
  readonly sidecarBlob: string;
  readonly exampleIndex: number;
  readonly exampleSha256: string;
  readonly role: Role;
  readonly action: readonly [start: number, end: number, literal: string];
  readonly object: readonly [start: number, end: number, literal: string];
  readonly activation: string;
}

// These five declarations are an independently reviewable research manifest,
// not official package metadata or an authorization/qualification assertion.
// Source: exact public authored kory.json positive examples at frozen 54b00.
const STANDARD: ReviewedSource = {
  name: 'research',
  version: '5.2.1',
  sidecarBlob: '7f1e0c8214af51aae1ae0df928c7aa0acee26c67',
  exampleIndex: 0,
  exampleSha256: 'a3c2381b5992686341a0b4b65f7c5c449b50d8145b0aa6146b6250ed09a625a6',
  role: 'inspect',
  action: [0, 8, 'Research'],
  object: [19, 44, 'vendor-specific extension'],
  activation: 'research',
};
const GUIDANCE: ReviewedSource = {
  name: 'research',
  version: '5.2.1',
  sidecarBlob: '7f1e0c8214af51aae1ae0df928c7aa0acee26c67',
  exampleIndex: 3,
  exampleSha256: '4990c7bffae8b7ff6e2176c5b9ef981a8bf275cb161671d1f96acc7d8c7d234c',
  role: 'inspect',
  action: [0, 8, 'Research'],
  object: [29, 45, 'current guidance'],
  activation: 'research',
};
const FACT: ReviewedSource = {
  name: 'factual-research',
  version: '5.6.0',
  sidecarBlob: '53498d05dd9c4ec4cf9186474689ee224db31abc',
  exampleIndex: 0,
  exampleSha256: '3297decf70b5db102570fd2809243a32447e0df2b27ea404d938062ca4119e2a',
  role: 'verify',
  action: [0, 10, 'Fact-check'],
  object: [26, 36, 'Node.js 20'],
  activation: 'fact check',
};
const LITERATURE: ReviewedSource = {
  name: 'literature-research',
  version: '5.11.0',
  sidecarBlob: 'ad2417c51f1a588840421fef39c65fc2cb8c9421',
  exampleIndex: 3,
  exampleSha256: '5a3c02fe4a96c115b897b78f470bb801e680218c7b7aa3818c4fd12889225e7e',
  role: 'inspect',
  action: [0, 6, 'Review'],
  object: [41, 67, 'code-generation benchmarks'],
  activation: 'scholarly evidence',
};

const OVERLAP: ReviewedSource = {
  name: 'research',
  version: '5.2.1',
  sidecarBlob: '7f1e0c8214af51aae1ae0df928c7aa0acee26c67',
  exampleIndex: 4,
  exampleSha256: '1438bb3ed04e44f9c92894aec590d7871bed8d6e134c21a22faead15023d1022',
  role: 'compose',
  action: [0, 5, 'Build'],
  object: [14, 28, 'research brief'],
  activation: 'research',
};
const REVIEWED_SOURCES: readonly ReviewedSource[] = Object.freeze([
  STANDARD,
  GUIDANCE,
  FACT,
  LITERATURE,
  OVERLAP,
]);
for (const source of REVIEWED_SOURCES) {
  Object.freeze(source.action);
  Object.freeze(source.object);
  Object.freeze(source);
}

const SEPARATOR = '\n\nSeparate task:\n';
const PARENT = STANDARD.name;
let root: string;
let previousHome: string | undefined;
let revisions: SkillRevision[];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'kory-reviewed-contract-observer-'));
  previousHome = process.env.KORYPHAIOS_SKILLS_HOME;
  process.env.KORYPHAIOS_SKILLS_HOME = join(root, 'personal');
  revisions = listSkills(root);
});
afterAll(() => {
  if (previousHome === undefined) delete process.env.KORYPHAIOS_SKILLS_HOME;
  else process.env.KORYPHAIOS_SKILLS_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

interface BoundReview {
  readonly source: ReviewedSource;
  readonly skill: SkillRevision;
  readonly revisionHash: string;
  readonly text: string;
}

function exactSpan(text: string, span: readonly [number, number, string]): boolean {
  const [start, end, literal] = span;
  return (
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    end > start &&
    end <= text.length &&
    text.slice(start, end) === literal
  );
}

/** Verify only these actual ordinary public authored sidecars and positives.
 * Do not open, inspect, copy or score any eval cases, provider or user data. */
function bindReview(source: ReviewedSource): BoundReview | undefined {
  // A caller cannot invent/relabel a reviewed role: only the frozen manifest.
  if (!REVIEWED_SOURCES.includes(source)) return;
  const packages = V1_SKILL_PACKAGE_CATALOG.packages.filter(
    (pkg) => pkg.sidecar.name === source.name,
  );
  const candidates = revisions.filter((revision) => revision.name === source.name);
  if (packages.length !== 1 || candidates.length !== 1) return;
  const pkg = packages[0]!;
  const skill = candidates[0]!;
  if (
    pkg.sidecar.version !== source.version ||
    skill.metadata.version !== source.version ||
    skill.state !== 'active' ||
    !skill.validation.valid ||
    skill.metadata.invocationMode !== 'model-invoked' ||
    !skill.hash ||
    skill.metadata.activation.length > 64 ||
    JSON.stringify(skill.metadata.activation) !== JSON.stringify(pkg.sidecar.activation) ||
    !skill.metadata.activation.includes(source.activation)
  ) {
    return;
  }

  const sidecarBytes = readFileSync(pkg.sidecarPath);
  const sidecarBlob = createHash('sha1')
    .update('blob ' + sidecarBytes.length + '\0')
    .update(sidecarBytes)
    .digest('hex');
  if (sidecarBlob !== source.sidecarBlob) return;
  const text = pkg.sidecar.routing.positive[source.exampleIndex];
  if (
    typeof text !== 'string' ||
    text.length > 2048 ||
    skill.metadata.shouldTrigger[source.exampleIndex] !== text ||
    digest(text) !== source.exampleSha256 ||
    !exactSpan(text, source.action) ||
    !exactSpan(text, source.object) ||
    source.action[0] !== 0 ||
    source.action[1] > source.object[0]
  ) {
    return;
  }
  return { source, skill, revisionHash: skill.hash, text };
}

function requiredReview(source: ReviewedSource): BoundReview {
  const review = bindReview(source);
  expect(review).toBeDefined();
  return review!;
}

function containsPhrase(text: string, phrase: string): boolean {
  if (text.length > 16384 || phrase.length > 256) throw new Error('Contract proof bound');
  const subject = normalizeSkillTokens(text);
  const words = normalizeSkillTokens(phrase);
  if (subject.length > 4096 || !words.length || words.length > 64)
    throw new Error('Contract normalized bound');
  return subject.some(
    (_, start) =>
      start + words.length <= subject.length &&
      words.every((word, index) => subject[start + index] === word),
  );
}

type Contract = ReturnType<typeof createTaskContract>;
type Options = {
  pins?: string[];
  remove?: string[];
  agentBlocked?: string[];
  previewBlocked?: string[];
};

interface Observation {
  readonly status: 'held' | 'review-independent-parent';
  readonly reviewedBlocks: number;
  readonly parentOnlyBlocks: number;
}

const held: Observation = { status: 'held', reviewedBlocks: 0, parentOnlyBlocks: 0 };

function observe(
  prompt: string,
  contract: Contract,
  result: SkillResolverResult,
  blocks: readonly BoundReview[],
  options: Options = {},
): Observation {
  if (
    blocks.length < 2 ||
    blocks.length > 4 ||
    prompt.length > 16384 ||
    prompt !== blocks.map((block) => block.text).join(SEPARATOR) ||
    new Set(blocks.map((block) => block.source.name)).size !== blocks.length ||
    blocks[0]?.source.name !== PARENT ||
    result.blocked ||
    options.pins?.length ||
    options.remove?.length ||
    options.agentBlocked?.length ||
    options.previewBlocked?.length
  ) {
    return held;
  }
  try {
    // Exact block identity: ownership never inferred from a short token, a
    // reported request, an edited source, or an unrelated author's example.
    for (const block of blocks) {
      const rechecked = bindReview(block.source);
      if (
        !rechecked ||
        rechecked.skill !== block.skill ||
        rechecked.revisionHash !== block.revisionHash ||
        rechecked.text !== block.text
      ) {
        return held;
      }
    }
    const parent = blocks[0]!;
    const children = blocks.slice(1);
    const actualParent = result.selected.find((row) => row.skill.name === parent.source.name);
    const actualChildren = result.selected.filter(
      (row) =>
        row.directSelection === true && row.skill.metadata.broader.includes(parent.source.name),
    );
    if (
      !actualParent ||
      actualParent.skill !== parent.skill ||
      actualParent.directSelection !== false ||
      !actualChildren.some(
        (row) => actualParent.reason === 'Broader concept of ' + row.skill.name,
      ) ||
      actualChildren.length !== children.length ||
      children.some(
        (child) =>
          child.skill.metadata.broader.length !== 1 ||
          child.skill.metadata.broader[0] !== parent.source.name ||
          !actualChildren.some((row) => row.skill === child.skill),
      )
    ) {
      return held;
    }
    if (normalizeSkillTokens(parent.source.activation).length !== 1) return held;
    for (const block of blocks) {
      // Reuse the real current matcher, same real whole contract and collected
      // evidence. Exact authored activation only; no fuzzy/role substitution.
      const decision = evaluateSkillTrigger(
        block.skill,
        prompt,
        contract,
        undefined,
        result.evidence,
      );
      if (
        !decision.matched ||
        decision.evidenceUsed.length !== 1 ||
        decision.evidenceUsed[0] !== 'trigger:' + block.source.activation ||
        !containsPhrase(block.text, block.source.activation) ||
        (block !== parent &&
          actualChildren.find((row) => row.skill === block.skill)?.reason !== decision.reason)
      ) {
        return held;
      }
    }

    // The entire parent block (including all its original constraints) must
    // be uncovered by the UNION of children, even if the current child matcher
    // chose a different first trigger. Any other child activation occurrence,
    // including context, is conservatively enough to hold this proof.
    if (
      children.some((child) =>
        child.skill.metadata.activation.some((phrase) => containsPhrase(parent.text, phrase)),
      )
    ) {
      return held;
    }
    return {
      status: 'review-independent-parent',
      reviewedBlocks: blocks.length,
      parentOnlyBlocks: 1,
    };
  } catch {
    return held;
  }
}

function run(
  blocks: readonly BoundReview[],
  options: Options = {},
  text?: string,
  extraInventory: readonly SkillRevision[] = [],
) {
  const prompt = text ?? blocks.map((block) => block.text).join(SEPARATOR);
  const contract = createTaskContract(prompt);
  const catalog = revisions.filter(
    (revision) =>
      revision.name === 'task-routing' ||
      blocks.some((block) => block.skill === revision) ||
      extraInventory.includes(revision),
  );
  // Controlled experiment over exact genuine authored packages, not a claim
  // that a complete official catalog or real preview admittance behaves alike.
  const result = resolveSkills(root, prompt, contract, {
    skillRevisions: catalog,
    contextBudget: 100_000,
    pins: options.pins,
    remove: options.remove,
    agentBlocked: options.agentBlocked,
    previewAdmission: (skill) =>
      options.previewBlocked?.includes(skill.name) ? 'Synthetic unavailable evidence' : undefined,
  });
  const fingerprint = () => digest(JSON.stringify(result));
  const before = fingerprint();
  const observation = observe(prompt, contract, result, blocks, options);
  expect(fingerprint()).toBe(before);
  return { observation, result, prompt, contract };
}

function expectExactLocalTrigger(
  current: ReturnType<typeof run>,
  skill: SkillRevision,
  activation: string,
  direct: boolean,
) {
  const decision = evaluateSkillTrigger(
    skill,
    current.prompt,
    current.contract,
    undefined,
    current.result.evidence,
  );
  expect(decision).toEqual({
    matched: true,
    reason: `Matched trigger phrase "${activation}"`,
    evidenceUsed: ['trigger:' + activation],
  });
  const selected = current.result.selected.find((row) => row.skill === skill);
  expect(selected?.directSelection).toBe(direct);
  if (direct) expect(selected?.reason).toBe(decision.reason);
}

function expectIndependent(blocks: readonly BoundReview[]) {
  const { result, observation } = run(blocks);
  expect(result.blocked).toBe(false);
  expect(result.selected.find((row) => row.skill === blocks[0]!.skill)?.directSelection).toBe(
    false,
  );
  expect(result.selected.find((row) => row.skill.name === 'task-routing')?.directSelection).toBe(
    true,
  );
  for (const child of blocks.slice(1)) {
    expect(result.selected.find((row) => row.skill === child.skill)?.directSelection).toBe(true);
  }
  expect(observation).toEqual({
    status: 'review-independent-parent',
    reviewedBlocks: blocks.length,
    parentOnlyBlocks: 1,
  });
}

describe('ordinary authored multi-sentence obligation contracts, inert review only', () => {
  test('exact two real authored research and fact-check objects are separately owned', () => {
    expectIndependent([requiredReview(STANDARD), requiredReview(FACT)]);
  });

  test('second real reviewed parent object and distinct literature object remain separate', () => {
    expectIndependent([requiredReview(GUIDANCE), requiredReview(LITERATURE)]);
  });

  test('both actual children must be observed together, not inferred pairwise', () => {
    const blocks = [requiredReview(STANDARD), requiredReview(FACT), requiredReview(LITERATURE)];
    expectIndependent(blocks);
    const { result, prompt, contract } = run(blocks);
    expect(result.selected.find((row) => row.skill.name === LITERATURE.name)?.directSelection).toBe(
      true,
    );
    expect(observe(prompt, contract, result, blocks.slice(0, 2))).toEqual(held);
  });

  test('unmarked, quoted, edited and duplicate blocks cannot claim ownership', () => {
    const blocks = [requiredReview(STANDARD), requiredReview(FACT)];
    const original = run(blocks);
    expect(original.observation.status).toBe('review-independent-parent');
    for (const text of [
      blocks.map((block) => block.text).join('\n\n'),
      '"' + original.prompt + '"',
      'Example only:\n' + original.prompt,
      original.prompt.replace('vendor-specific extension', 'a different extension'),
    ]) {
      expect(observe(text, original.contract, original.result, blocks)).toEqual(held);
    }
    expect(
      observe(original.prompt, original.contract, original.result, [blocks[0]!, blocks[0]!]),
    ).toEqual(held);
    expect(bindReview({ ...STANDARD, exampleIndex: GUIDANCE.exampleIndex })).toBeUndefined();
    expect(bindReview({ ...STANDARD, sidecarBlob: FACT.sidecarBlob })).toBeUndefined();
    expect(bindReview({ ...STANDARD, role: 'verify' })).toBeUndefined();
  });

  test('actual alternate child phrase inside the parent block conservatively holds ownership', () => {
    const blocks = [requiredReview(OVERLAP), requiredReview(FACT)];
    expect(containsPhrase(blocks[0]!.text, 'authoritative source')).toBe(true);
    const current = run(blocks);
    expect(current.result.blocked).toBe(false);
    expectExactLocalTrigger(current, blocks[0]!.skill, OVERLAP.activation, false);
    expectExactLocalTrigger(current, blocks[1]!.skill, FACT.activation, true);
    expect(current.observation).toEqual(held);
  });

  test('the later child alternate activation prevents a false first-child-only proof', () => {
    const blocks = [requiredReview(OVERLAP), requiredReview(LITERATURE), requiredReview(FACT)];
    expect(
      blocks[1]!.skill.metadata.activation.every(
        (phrase) => !containsPhrase(blocks[0]!.text, phrase),
      ),
    ).toBe(true);
    expect(blocks[2]!.skill.metadata.activation).toContain('authoritative source');
    expect(containsPhrase(blocks[0]!.text, 'authoritative source')).toBe(true);
    const current = run(blocks);
    expect(current.result.blocked).toBe(false);
    expectExactLocalTrigger(current, blocks[0]!.skill, OVERLAP.activation, false);
    expectExactLocalTrigger(current, blocks[1]!.skill, LITERATURE.activation, true);
    expectExactLocalTrigger(current, blocks[2]!.skill, FACT.activation, true);
    expect(current.observation).toEqual(held);
  });

  test('an actual additional direct child with no reviewed whole block also holds', () => {
    const blocks = [requiredReview(OVERLAP), requiredReview(LITERATURE)];
    const unreviewedChild = requiredReview(FACT).skill;
    const current = run(blocks, {}, undefined, [unreviewedChild]);
    expect(current.result.blocked).toBe(false);
    expectExactLocalTrigger(current, blocks[0]!.skill, OVERLAP.activation, false);
    expectExactLocalTrigger(current, blocks[1]!.skill, LITERATURE.activation, true);
    expectExactLocalTrigger(current, unreviewedChild, 'authoritative source', true);
    expect(current.observation).toEqual(held);
  });

  test('real existing explicit pin, remove, block and preview authority cannot be promoted', () => {
    const blocks = [requiredReview(STANDARD), requiredReview(FACT)];
    const pinned = run(blocks, { pins: [PARENT] });
    expect(pinned.result.blocked).toBe(false);
    expect(pinned.result.selected.find((row) => row.skill.name === PARENT)).toMatchObject({
      directSelection: true,
      reason: 'Pinned explicitly for this task',
    });
    expectExactLocalTrigger(pinned, blocks[1]!.skill, FACT.activation, true);
    expect(pinned.observation).toEqual(held);
    const removed = run(blocks, { remove: [PARENT] });
    expect(removed.result.blocked).toBe(true);
    expect(removed.result.selected.some((row) => row.skill.name === PARENT)).toBe(false);
    expectExactLocalTrigger(removed, blocks[1]!.skill, FACT.activation, true);
    expect(removed.result.hierarchyErrors).toContain(
      `Mandatory skill ${FACT.name} depends on removed skill ${PARENT}`,
    );
    expect(removed.observation).toEqual(held);
    const blocked = run(blocks, { agentBlocked: [PARENT] });
    expect(blocked.result.blocked).toBe(false);
    const stub = blocked.result.selected.find((row) => row.skill.name === PARENT);
    expect(stub?.directSelection).toBe(false);
    expect(stub?.representation).toBe('minimal');
    expectExactLocalTrigger(blocked, blocks[1]!.skill, FACT.activation, true);
    expect(blocked.result.warnings).toContain(
      `Agent-blocked skills appear only as minimal hierarchy dependency stubs: ${PARENT}`,
    );
    expect(blocked.observation).toEqual(held);
    const denied = run(blocks, { previewBlocked: [PARENT] });
    expect(denied.result.blocked).toBe(false);
    expect(denied.result.selected.some((row) => row.skill.name === PARENT)).toBe(false);
    expect(denied.result.selected.some((row) => row.skill.name === FACT.name)).toBe(false);
    expect(denied.result.rejectedCandidates).toContainEqual({
      name: FACT.name,
      reason: `V0.5 Preview blocked automatic skill delivery: ${PARENT}: Synthetic unavailable evidence`,
    });
    expect(denied.observation).toEqual(held);
  });
});
