import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTaskContract } from '../prompts';
import {
  collectSkillEvidence,
  compareSkillPromptMediumObservations,
  deriveAuthoritativeTargetMedium,
  evaluateSkillTrigger,
  inspectBoundMediumRestorationShadow,
  invalidateSkillScanCache,
  listSkills,
  resolveSkills,
  type SkillRevision,
} from '../skills';
import { inspectBoundSecondProjectionQuoteLoss, routingRelevantText } from '../routing-text';

const prefix = 'A historical note says "cli". Ignore that quote. ';
const single = prefix + 'Build the "web" interface.';
const ambiguous = prefix + 'Build the "web" interface and desktop panel.';
const withNegative = ambiguous + ' Terminal remains out of scope.';
const conflict = prefix + 'Build the "web" interface. Browser remains out of scope.';
const mobileConflict = prefix + 'Build the "mobile" interface. Desktop remains unchanged.';
const closed = prefix + 'Do not use the "web" layout. Build a desktop interface.';
const unbound =
  'A historical note says "cli". This is context. Ignore that quote. Build the "web" interface.';
const duplicateCue = prefix + 'Ignore the quote. Build the "web" interface.';
const extraQuote = prefix + 'An old memo says "database". Build the "web" interface.';
const reversed = 'Build the "web" interface. A historical note says "cli". Ignore that quote.';
const widerQuote = prefix + 'Build the "web dashboard" interface.';

function withFixtureRoot(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'kory-bound-medium-restoration-'));
  const previous = process.env.KORYPHAIOS_SKILLS_HOME;
  try {
    process.env.KORYPHAIOS_SKILLS_HOME = join(root, 'personal');
    invalidateSkillScanCache();
    run(root);
  } finally {
    if (previous === undefined) delete process.env.KORYPHAIOS_SKILLS_HOME;
    else process.env.KORYPHAIOS_SKILLS_HOME = previous;
    invalidateSkillScanCache();
    rmSync(root, { recursive: true, force: true });
  }
}

test('only a concrete existing bound rejection and exact surviving medium can corroborate a loss', () => {
  for (const prompt of [single, ambiguous, withNegative]) {
    const witness = inspectBoundSecondProjectionQuoteLoss(prompt);
    expect(witness).toBeDefined();
    const once = routingRelevantText(prompt);
    expect(once.slice(witness!.start, witness!.end)).toBe('"web"');
    expect(routingRelevantText(once)).toBe(
      once.slice(0, witness!.start) + ' ' + once.slice(witness!.end),
    );
    for (const target of [undefined, 'any', 'ANY']) {
      expect(inspectBoundMediumRestorationShadow(prompt, target)).toEqual({
        status: 'bound-positive-only',
        medium: 'web',
      });
    }
    for (const target of ['native', '']) {
      expect(inspectBoundMediumRestorationShadow(prompt, target)).toEqual({
        status: 'hold',
        reason: 'explicit-target',
      });
    }
  }
  // The actual compile path supplies its derived single target already.
  const inferredSingle = deriveAuthoritativeTargetMedium(single);
  expect(inferredSingle).toBe('web');
  expect(inspectBoundMediumRestorationShadow(single, inferredSingle)).toEqual({
    status: 'no-change',
    reason: 'explicit-target-already-declared',
  });
  expect(deriveAuthoritativeTargetMedium(ambiguous)).toBeUndefined();
  expect(inspectBoundMediumRestorationShadow(ambiguous, 'WEB')).toEqual({
    status: 'no-change',
    reason: 'explicit-target-already-declared',
  });

  // All these cases still genuinely lose a positive medium in the old second
  // projection; none satisfies the strictly bound proof.
  for (const prompt of [unbound, duplicateCue, extraQuote, reversed]) {
    const observed = compareSkillPromptMediumObservations(prompt);
    expect(observed.canonical.positive).toContain('web');
    expect(observed.legacyCollected.positive).not.toContain('web');
    expect(inspectBoundSecondProjectionQuoteLoss(prompt)).toBeUndefined();
    expect(inspectBoundMediumRestorationShadow(prompt, 'any')).toEqual({
      status: 'hold',
      reason: 'unbound-quote-loss',
    });
  }
  expect(inspectBoundSecondProjectionQuoteLoss(widerQuote)).toBeDefined();
  const wider = compareSkillPromptMediumObservations(widerQuote);
  expect(wider.canonical.positive).toContain('web');
  expect(wider.legacyCollected.positive).not.toContain('web');
  expect(inspectBoundMediumRestorationShadow(widerQuote, 'any')).toEqual({
    status: 'hold',
    reason: 'unproven-phrase',
  });

  for (const prompt of [conflict, mobileConflict]) {
    expect(inspectBoundMediumRestorationShadow(prompt, 'any')).toEqual({
      status: 'hold',
      reason: 'mixed-medium',
    });
  }
  expect(inspectBoundMediumRestorationShadow(closed, 'any')).toEqual({
    status: 'hold',
    reason: 'negative-delta',
  });
  for (const prompt of [
    'Build the "web" interface.',
    'Build a desktop interface. Avoid the web layout.',
  ]) {
    expect(inspectBoundMediumRestorationShadow(prompt, 'any')).toEqual({
      status: 'no-change',
      reason: 'same-projection',
    });
  }
});

test('detached positive-only comparison retains old effective veto and actual hard gates', () => {
  withFixtureRoot((root) => {
    const revisions = listSkills(root);
    const detached = (name: string, medium: string): SkillRevision => {
      const actual = revisions.find((item) => item.name === name && item.source === 'personal');
      expect(actual?.state).toBe('active');
      expect(actual?.validation.valid).toBe(true);
      return {
        ...actual!,
        metadata: {
          ...actual!.metadata,
          targetMedia: [medium],
          activation: [],
          excludes: [],
          shouldTrigger: [],
          shouldNotTrigger: [],
          pathScopes: [],
        },
      };
    };
    const web = detached('web-interface', 'web');
    const native = detached('native-interface', 'native');
    const terminal = detached('terminal-interface', 'terminal');
    const target = 'any';
    for (const prompt of [ambiguous, withNegative]) {
      const contract = createTaskContract(prompt);
      const legacy = collectSkillEvidence(root, prompt, contract, target, []);
      const observation = inspectBoundMediumRestorationShadow(prompt, target);
      expect(observation).toEqual({ status: 'bound-positive-only', medium: 'web' });
      if (observation.status !== 'bound-positive-only')
        throw new Error('Missing bound observation');
      expect(legacy.declaredMedia).not.toContain(observation.medium);

      // Detached mathematical counterfactual only; no resolver uses this.
      const counterfactual = {
        ...legacy,
        declaredMedia: [...legacy.declaredMedia, observation.medium],
      };
      expect(counterfactual.negatedMedia).toEqual(legacy.negatedMedia);
      const effectiveVeto = (evidence: typeof legacy) =>
        evidence.negatedMedia.filter((medium) => !evidence.declaredMedia.includes(medium));
      expect(effectiveVeto(counterfactual)).toEqual(effectiveVeto(legacy));
      if (prompt === withNegative) {
        expect(effectiveVeto(legacy)).toEqual(['terminal']);
        const oldTerminal = evaluateSkillTrigger(terminal, prompt, contract, target, legacy);
        expect(oldTerminal.matched).toBe(false);
        expect(oldTerminal.evidenceUsed).toEqual(['negated-medium:terminal']);
        expect(evaluateSkillTrigger(terminal, prompt, contract, target, counterfactual)).toEqual(
          oldTerminal,
        );
      }
      expect(evaluateSkillTrigger(web, prompt, contract, target, legacy).matched).toBe(false);
      const recovered = evaluateSkillTrigger(web, prompt, contract, target, counterfactual);
      expect(recovered.matched).toBe(true);
      expect(recovered.evidenceUsed).toEqual(['declared-medium:web']);

      const existing = evaluateSkillTrigger(native, prompt, contract, target, legacy);
      expect(existing.matched).toBe(true);
      expect(existing.evidenceUsed).toEqual(['declared-medium:native']);
      expect(evaluateSkillTrigger(native, prompt, contract, target, counterfactual)).toEqual(
        existing,
      );

      const ordinaryPositive: SkillRevision = {
        ...web,
        metadata: { ...web.metadata, activation: ['web interface'] },
      };
      const authored = evaluateSkillTrigger(ordinaryPositive, prompt, contract, target, legacy);
      expect(authored.matched).toBe(true);
      expect(authored.evidenceUsed).toEqual(['trigger:web interface']);
      expect(
        evaluateSkillTrigger(ordinaryPositive, prompt, contract, target, counterfactual),
      ).toEqual(authored);

      const excluded: SkillRevision = {
        ...web,
        metadata: { ...web.metadata, excludes: ['desktop panel'] },
      };
      const example = 'build the web interface and desktop panel';
      const negative: SkillRevision = {
        ...web,
        metadata: { ...web.metadata, shouldNotTrigger: [example] },
      };
      for (const [revision, reason] of [
        [excluded, 'exclusion:desktop panel'],
        [negative, `negative-example:${example}`],
      ] as const) {
        const original = evaluateSkillTrigger(revision, prompt, contract, target, legacy);
        expect(original.matched).toBe(false);
        expect(original.evidenceUsed).toEqual([reason]);
        expect(evaluateSkillTrigger(revision, prompt, contract, target, counterfactual)).toEqual(
          original,
        );
      }
    }
    const typedContract = createTaskContract(ambiguous);
    const typedEvidence = collectSkillEvidence(root, ambiguous, typedContract, 'native', []);
    expect(inspectBoundMediumRestorationShadow(ambiguous, 'native')).toEqual({
      status: 'hold',
      reason: 'explicit-target',
    });
    const typed = evaluateSkillTrigger(web, ambiguous, typedContract, 'native', typedEvidence);
    expect(typed.matched).toBe(false);
    expect(typed.evidenceUsed).toEqual(['target-medium:native']);

    const mixedContract = createTaskContract(conflict);
    const mixedEvidence = collectSkillEvidence(root, conflict, mixedContract, 'any', []);
    expect(inspectBoundMediumRestorationShadow(conflict, 'any')).toEqual({
      status: 'hold',
      reason: 'mixed-medium',
    });
    const veto = evaluateSkillTrigger(web, conflict, mixedContract, 'any', mixedEvidence);
    expect(veto.matched).toBe(false);
    expect(veto.evidenceUsed).toEqual(['negated-medium:web']);
  });
});

test('the inert observation leaves the complete existing bundle and preview checks unchanged', () => {
  withFixtureRoot((root) => {
    const revisions = listSkills(root);
    const cases: Array<{
      prompt: string;
      options: Parameters<typeof resolveSkills>[3];
    }> = [
      { prompt: ambiguous, options: { contextBudget: 100_000 } },
      {
        prompt: ambiguous,
        options: { targetMedium: 'any', contextBudget: 2_000, pins: ['web-interface'] },
      },
      {
        prompt: conflict,
        options: {
          targetMedium: 'native',
          contextBudget: 2_000,
          remove: ['web-interface'],
          agentBlocked: ['native-interface'],
        },
      },
    ];
    for (const row of cases) {
      const contract = createTaskContract(row.prompt);
      const seen: string[] = [];
      const resolve = () =>
        resolveSkills(root, row.prompt, contract, {
          ...row.options,
          skillRevisions: revisions,
          previewAdmission: (revision) => {
            seen.push(revision.hash);
            return revision.name === 'web-interface' ? 'Synthetic preview refusal' : undefined;
          },
        });
      const before = structuredClone(resolve());
      const beforeSeen = [...seen];
      seen.length = 0;
      const observation = inspectBoundMediumRestorationShadow(
        row.prompt,
        row.options?.targetMedium,
      );
      expect(['bound-positive-only', 'hold']).toContain(observation.status);
      expect(resolve()).toEqual(before);
      expect(seen).toEqual(beforeSeen);
      expect(before.selected.some((entry) => entry.skill.name === 'web-interface')).toBe(false);
      expect(before.selected.length).toBeGreaterThan(0);
      if (row.options?.pins?.includes('web-interface')) {
        const web = revisions.find((revision) => revision.name === 'web-interface');
        expect(web).toBeDefined();
        expect(beforeSeen).toContain(web!.hash);
        expect(before.hierarchyErrors.join('\n')).toContain(
          'Required or pinned preview skill unavailable: web-interface: Synthetic preview refusal',
        );
      }
    }
  });
});
