import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTaskContract } from '../prompts';
import {
  collectSkillEvidence,
  deriveAuthoritativeTargetMedium,
  evaluateSkillTrigger,
  invalidateSkillScanCache,
  listSkills,
  resolveSkills,
  type SkillEvidence,
  type SkillRevision,
} from '../skills';
import { routingRelevantText } from '../routing-text';

type Channel = 'domains' | 'topologies';

// Inert diagnostic of the current candidate-generation semantics. These are
// not desired future routing labels and do not grant preview/admission.
test('separates closed collected aliases from actual authored trigger authority', () => {
  const root = mkdtempSync(join(tmpdir(), 'kory-collected-evidence-provenance-'));
  const previous = process.env.KORYPHAIOS_SKILLS_HOME;
  try {
    process.env.KORYPHAIOS_SKILLS_HOME = join(root, 'personal');
    invalidateSkillScanCache();
    const revisions = listSkills(root);
    const get = (name: string): SkillRevision => {
      const revision = revisions.find((item) => item.name === name && item.source === 'personal');
      expect(revision?.state).toBe('active');
      expect(revision?.validation.valid).toBe(true);
      return revision!;
    };
    const withoutFact = (
      evidence: SkillEvidence,
      channel: Channel,
      value: string,
    ): SkillEvidence => ({
      ...evidence,
      [channel]: evidence[channel].filter((fact) => fact !== value),
    });

    const examples = [
      {
        skill: 'information-architecture',
        alias: 'navigation',
        channel: 'domains',
        value: 'information-architecture',
        reason: 'domain:information-architecture',
        prompt: 'Write a short status note about the color palette. Navigation remains unchanged.',
      },
      {
        skill: 'statistical-inference',
        alias: 'uncertainty',
        channel: 'domains',
        value: 'statistical-inference',
        reason: 'domain:statistical-inference',
        prompt: 'Write a team status note. Uncertainty remains out of scope.',
      },
      {
        skill: 'compiler-runtime-backend',
        alias: 'compiler',
        channel: 'topologies',
        value: 'compiler-runtime',
        reason: 'topology:compiler-runtime',
        prompt: 'Write a brief team status note. Compiler remains unchanged.',
      },
    ] as const;

    for (const row of examples) {
      const skill = get(row.skill);
      const contract = createTaskContract(row.prompt);
      const evidence = collectSkillEvidence(root, row.prompt, contract, undefined, []);
      expect(skill.metadata.activation).not.toContain(row.alias);
      expect(evidence[row.channel]).toContain(row.value);
      expect(evidence.contextPaths).toEqual([]);
      expect(evidence.negatedMedia).toEqual([]);

      const baseline = evaluateSkillTrigger(skill, row.prompt, contract, undefined, evidence);
      expect(baseline.matched).toBe(true);
      expect(baseline.evidenceUsed).toEqual([row.reason]);

      // This changes only one collected fact in a detached synthetic view.
      // No actual resolver output, metadata, qualification or gate changes.
      const counterfactual = evaluateSkillTrigger(
        skill,
        row.prompt,
        contract,
        undefined,
        withoutFact(evidence, row.channel, row.value),
      );
      expect(counterfactual.matched).toBe(false);
      expect(counterfactual.evidenceUsed).toEqual([]);
      expect(evidence[row.channel]).toContain(row.value);

      // Reuse the actual scope matcher rather than inventing a new negation
      // parser. A detached one-phrase control must hit its real veto before
      // the collected fact can win. This does not edit the authored package.
      const scopeControl: SkillRevision = {
        ...skill,
        metadata: { ...skill.metadata, activation: [row.alias] },
      };
      const closed = evaluateSkillTrigger(scopeControl, row.prompt, contract, undefined, evidence);
      expect(closed.matched).toBe(false);
      expect(closed.evidenceUsed).toEqual([`negated-trigger:${row.alias}`]);
    }

    const info = get('information-architecture');
    const mixed = 'Navigation remains unchanged. Create a taxonomy for the notes.';
    const mixedContract = createTaskContract(mixed);
    const mixedEvidence = collectSkillEvidence(root, mixed, mixedContract, undefined, []);
    expect(mixedEvidence.domains).toContain('information-architecture');
    const mixedWithoutDomain = evaluateSkillTrigger(
      info,
      mixed,
      mixedContract,
      undefined,
      withoutFact(mixedEvidence, 'domains', 'information-architecture'),
    );
    expect(mixedWithoutDomain.matched).toBe(true);
    expect(mixedWithoutDomain.evidenceUsed).toEqual(['trigger:taxonomy']);

    // A later live alias must not be suppressed by a previous closed one.
    // A positive occurrence is still not proof that a whole duty is asked,
    // as the ordinary contextual mention demonstrates.
    const aliasRevision: SkillRevision = {
      ...info,
      metadata: { ...info.metadata, activation: ['navigation'] },
    };
    for (const prompt of [
      'Navigation remains unchanged. Rework navigation.',
      'Write a short note about navigation already completed.',
    ]) {
      const contract = createTaskContract(prompt);
      const evidence = collectSkillEvidence(root, prompt, contract, undefined, []);
      const authored = evaluateSkillTrigger(info, prompt, contract, undefined, evidence);
      expect(authored.evidenceUsed).toEqual(['domain:information-architecture']);
      const liveAlias = evaluateSkillTrigger(aliasRevision, prompt, contract, undefined, evidence);
      expect(liveAlias.matched).toBe(true);
      expect(liveAlias.evidenceUsed).toEqual(['trigger:navigation']);
    }

    // A first collected fact can mask an independently matching later
    // authored example. Use a detached neutral revision to prove the source
    // ordering; do not mutate real metadata or train on evaluation tasks.
    const example = 'Write a brief note about navigation.';
    const fixtureRevision: SkillRevision = {
      ...info,
      metadata: {
        ...info.metadata,
        activation: [],
        excludes: [],
        shouldTrigger: [example],
        shouldNotTrigger: [],
        pathScopes: [],
      },
    };
    const exampleContract = createTaskContract(example);
    const exampleEvidence = collectSkillEvidence(root, example, exampleContract, undefined, []);
    const first = evaluateSkillTrigger(
      fixtureRevision,
      example,
      exampleContract,
      undefined,
      exampleEvidence,
    );
    expect(first.evidenceUsed).toEqual(['domain:information-architecture']);
    const independent = evaluateSkillTrigger(
      fixtureRevision,
      example,
      exampleContract,
      undefined,
      withoutFact(exampleEvidence, 'domains', 'information-architecture'),
    );
    expect(independent.matched).toBe(true);
    expect(independent.evidenceUsed).toEqual([`example:${example}`]);

    // The real resolver's existing preview denial remains authoritative.
    // This is a synthetic local refusal, not actual qualification evidence.
    const prompt = examples[0].prompt;
    const contract = createTaskContract(prompt);
    const checked: string[] = [];
    const denied = resolveSkills(root, prompt, contract, {
      skillRevisions: revisions,
      contextBudget: 100_000,
      previewAdmission: (revision) => {
        if (revision.name !== info.name) return undefined;
        checked.push(revision.hash);
        return 'Synthetic ordinary preview refusal';
      },
    });
    expect(checked).toEqual([info.hash]);
    expect(denied.selected.some((item) => item.skill.name === info.name)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.KORYPHAIOS_SKILLS_HOME;
    else process.env.KORYPHAIOS_SKILLS_HOME = previous;
    invalidateSkillScanCache();
    rmSync(root, { recursive: true, force: true });
  }
});

test('records the current one-pass versus repeated routing mask divergence', () => {
  const root = mkdtempSync(join(tmpdir(), 'kory-routing-mask-provenance-'));
  try {
    const prompt = 'A historical note says "cli". Ignore that quote. Build the "web" layout.';
    const once = routingRelevantText(prompt);
    const twice = routingRelevantText(once);
    expect(once).not.toContain('"cli"');
    expect(once).toContain('"web"');
    expect(twice).not.toContain('"web"');
    expect(deriveAuthoritativeTargetMedium(prompt)).toBe('web');

    const contract = createTaskContract(prompt);
    const inferred = collectSkillEvidence(root, prompt, contract, undefined, []);
    expect(inferred.declaredMedia).not.toContain('web');
    const confirmed = collectSkillEvidence(root, prompt, contract, 'web', []);
    expect(confirmed.declaredMedia).toContain('web');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
