import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerLiveModelResolver } from '../../providers/models';
import { compilePrompt, createTaskContract } from '../prompts';
import {
  collectSkillEvidence,
  compareSkillPromptMediumObservations,
  deriveAuthoritativeTargetMedium,
  evaluateSkillTrigger,
  invalidateSkillScanCache,
  listSkills,
  type SkillEvidence,
  type SkillRevision,
} from '../skills';

const decoy = 'A historical note says "cli". Ignore that quote. ';
const single = decoy + 'Build the "web" interface.';
const ambiguous = decoy + 'Build the "web" interface and desktop panel.';
const closed = decoy + 'Do not use the "web" layout. Build a desktop interface.';
const conflict = decoy + 'Build the "web" interface. Browser remains out of scope.';
const normalizedConflict = decoy + 'Build the "mobile" interface. Desktop remains unchanged.';
const stableNovel = 'Design a custom language rendering toolkit and desktop interface.';

function withFixtureRoot(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'kory-medium-observation-shadow-'));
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

const normalize = (medium: string) => (medium === 'mobile' ? 'native' : medium);
const distinct = (media: readonly string[]) => [...new Set(media)];

type PromptMedium = ReturnType<typeof compareSkillPromptMediumObservations>['canonical'];

function project(legacy: SkillEvidence, medium: PromptMedium, target?: string): SkillEvidence {
  return {
    ...legacy,
    declaredMedia: distinct([
      ...(target ? [target.toLowerCase()] : []),
      ...medium.positive.map(normalize),
      ...legacy.declaredMedia.filter((item) => item === 'novel-toolkit'),
    ]),
    // Keep the actual collector's order and multiplicity for negated media.
    negatedMedia: medium.negated.map(normalize),
  };
}

// Detached compatibility observation only. This is deliberately not a
// candidate-admission function. Even a HOLD retains the naive counterfactual
// only to prove its defect. The source resolver never sees this result.
function assessShadow(legacy: SkillEvidence, canonical: PromptMedium, target?: string) {
  const counterfactual = project(legacy, canonical, target);
  const positives = distinct(canonical.positive.map(normalize));
  const negatives = distinct(canonical.negated.map(normalize));
  const mixed = positives.filter((medium) => negatives.includes(medium));
  const legacyVeto = distinct(
    legacy.negatedMedia.filter((medium) => !legacy.declaredMedia.includes(medium)),
  );
  const remainingVeto = counterfactual.negatedMedia.filter(
    (medium) => !counterfactual.declaredMedia.includes(medium),
  );
  const lostLegacyVeto = legacyVeto.filter((medium) => !remainingVeto.includes(medium));
  return {
    counterfactual,
    mixed,
    lostLegacyVeto,
    status: mixed.length || lostLegacyVeto.length ? ('hold' as const) : ('detached-only' as const),
  };
}

test('typed observation preserves legacy media and explicit targets', () => {
  withFixtureRoot((root) => {
    const cases = [
      {
        prompt: 'Build the "web" interface.',
        canonical: { positive: ['web'], negated: [] },
        legacyCollected: { positive: ['web'], negated: [] },
        authoritative: 'web',
      },
      {
        prompt: single,
        canonical: { positive: ['web'], negated: [] },
        legacyCollected: { positive: [], negated: [] },
        authoritative: 'web',
      },
      {
        prompt: ambiguous,
        canonical: { positive: ['web', 'native'], negated: [] },
        legacyCollected: { positive: ['native'], negated: [] },
        authoritative: undefined,
      },
      {
        prompt: closed,
        canonical: { positive: ['native'], negated: ['web'] },
        legacyCollected: { positive: ['native'], negated: [] },
        authoritative: 'native',
      },
      {
        prompt: conflict,
        canonical: { positive: ['web'], negated: ['web'] },
        legacyCollected: { positive: [], negated: ['web'] },
        authoritative: 'web',
      },
      {
        prompt: normalizedConflict,
        canonical: { positive: ['mobile'], negated: ['native'] },
        legacyCollected: { positive: [], negated: ['native'] },
        authoritative: 'native',
      },
      {
        prompt: 'Ignore that quote: "web". Build a desktop interface.',
        canonical: { positive: ['native'], negated: [] },
        legacyCollected: { positive: ['native'], negated: [] },
        authoritative: 'native',
      },
      {
        prompt: 'Build a desktop interface. Avoid the web layout.',
        canonical: { positive: ['native'], negated: ['web'] },
        legacyCollected: { positive: ['native'], negated: ['web'] },
        authoritative: 'native',
      },
      {
        prompt: stableNovel,
        canonical: { positive: ['native'], negated: [] },
        legacyCollected: { positive: ['native'], negated: [] },
        authoritative: 'native',
      },
    ];
    for (const row of cases) {
      const observed = compareSkillPromptMediumObservations(row.prompt);
      expect(observed).toEqual({ canonical: row.canonical, legacyCollected: row.legacyCollected });
      expect(deriveAuthoritativeTargetMedium(row.prompt)).toBe(row.authoritative);
      for (const target of [undefined, 'any', 'native', 'WEB', '']) {
        const legacy = collectSkillEvidence(
          root,
          row.prompt,
          createTaskContract(row.prompt),
          target,
          [],
        );
        const original = structuredClone(legacy);
        expect(project(legacy, observed.legacyCollected, target)).toEqual(legacy);
        const shadow = assessShadow(legacy, observed.canonical, target);
        expect(legacy).toEqual(original);
        expect(shadow.counterfactual).toEqual({
          ...original,
          declaredMedia: shadow.counterfactual.declaredMedia,
          negatedMedia: shadow.counterfactual.negatedMedia,
        });
        if (row.prompt === stableNovel) {
          expect(legacy.declaredMedia).toContain('novel-toolkit');
          expect(shadow.counterfactual).toEqual(legacy);
        }
      }
    }
    const detached = compareSkillPromptMediumObservations(single);
    detached.canonical.positive.push('synthetic');
    expect(compareSkillPromptMediumObservations(single).canonical.positive).toEqual(['web']);
  });
});

test('a detached medium change cannot override existing typed or authored hard negatives', () => {
  withFixtureRoot((root) => {
    const revision = listSkills(root).find(
      (item) => item.name === 'web-interface' && item.source === 'personal',
    );
    expect(revision?.state).toBe('active');
    expect(revision?.validation.valid).toBe(true);
    const web: SkillRevision = {
      ...revision!,
      metadata: {
        ...revision!.metadata,
        targetMedia: ['web'],
        activation: [],
        excludes: [],
        shouldTrigger: [],
        shouldNotTrigger: [],
        pathScopes: [],
      },
    };
    const inspect = (prompt: string, target?: string) => {
      const contract = createTaskContract(prompt);
      const legacy = collectSkillEvidence(root, prompt, contract, target, []);
      const observed = compareSkillPromptMediumObservations(prompt);
      return { contract, legacy, ...assessShadow(legacy, observed.canonical, target) };
    };
    for (const target of [undefined, 'any']) {
      const row = inspect(ambiguous, target);
      expect(row.status).toBe('detached-only');
      expect(row.legacy.declaredMedia).not.toContain('web');
      expect(row.counterfactual.declaredMedia).toContain('web');
      expect(evaluateSkillTrigger(web, ambiguous, row.contract, target, row.legacy).matched).toBe(
        false,
      );
      const ordinary = evaluateSkillTrigger(
        web,
        ambiguous,
        row.contract,
        target,
        row.counterfactual,
      );
      expect(ordinary.matched).toBe(true);
      expect(ordinary.evidenceUsed).toEqual(['declared-medium:web']);
    }

    const typed = inspect(ambiguous, 'NATIVE');
    for (const evidence of [typed.legacy, typed.counterfactual]) {
      const decision = evaluateSkillTrigger(web, ambiguous, typed.contract, 'NATIVE', evidence);
      expect(decision.matched).toBe(false);
      expect(decision.evidenceUsed).toEqual(['target-medium:native']);
    }

    const authored = inspect(ambiguous, 'any');
    const excluded: SkillRevision = {
      ...web,
      metadata: { ...web.metadata, excludes: ['desktop panel'] },
    };
    const negativeExample = 'build the web interface and desktop panel';
    const negative: SkillRevision = {
      ...web,
      metadata: { ...web.metadata, shouldNotTrigger: [negativeExample] },
    };
    for (const evidence of [authored.legacy, authored.counterfactual]) {
      const exclusionDecision = evaluateSkillTrigger(
        excluded,
        ambiguous,
        authored.contract,
        'any',
        evidence,
      );
      const negativeDecision = evaluateSkillTrigger(
        negative,
        ambiguous,
        authored.contract,
        'any',
        evidence,
      );
      expect(exclusionDecision.matched).toBe(false);
      expect(exclusionDecision.evidenceUsed).toEqual(['exclusion:desktop panel']);
      expect(negativeDecision.matched).toBe(false);
      expect(negativeDecision.evidenceUsed).toEqual([`negative-example:${negativeExample}`]);
    }

    const rejected = inspect(closed, 'any');
    const general: SkillRevision = {
      ...web,
      metadata: { ...web.metadata, activation: ['interface'] },
    };
    expect(rejected.counterfactual.negatedMedia).toContain('web');
    expect(
      evaluateSkillTrigger(general, closed, rejected.contract, 'any', rejected.legacy).matched,
    ).toBe(true);
    const rejection = evaluateSkillTrigger(
      general,
      closed,
      rejected.contract,
      'any',
      rejected.counterfactual,
    );
    expect(rejection.matched).toBe(false);
    expect(rejection.evidenceUsed).toEqual(['negated-medium:web']);
    const closedActivation: SkillRevision = {
      ...web,
      metadata: { ...web.metadata, activation: ['web'] },
    };
    const oldActivation = evaluateSkillTrigger(
      closedActivation,
      closed,
      rejected.contract,
      'any',
      rejected.legacy,
    );
    const newActivation = evaluateSkillTrigger(
      closedActivation,
      closed,
      rejected.contract,
      'any',
      rejected.counterfactual,
    );
    expect(oldActivation.matched).toBe(false);
    expect(oldActivation.evidenceUsed).toEqual(['negated-trigger:web']);
    expect(newActivation.matched).toBe(false);

    // Demonstrate why a naive canonical switch is not an admissible fix.
    const mixed = inspect(conflict, 'any');
    expect(mixed.status).toBe('hold');
    expect(mixed.mixed).toEqual(['web']);
    expect(mixed.lostLegacyVeto).toEqual(['web']);
    const oldDecision = evaluateSkillTrigger(web, conflict, mixed.contract, 'any', mixed.legacy);
    const naiveDecision = evaluateSkillTrigger(
      web,
      conflict,
      mixed.contract,
      'any',
      mixed.counterfactual,
    );
    expect(oldDecision.matched).toBe(false);
    expect(oldDecision.evidenceUsed).toEqual(['negated-medium:web']);
    expect(naiveDecision.matched).toBe(true);
    expect(naiveDecision.evidenceUsed).toEqual(['declared-medium:web']);
    const mobile = inspect(normalizedConflict, 'any');
    expect(mobile.status).toBe('hold');
    expect(mobile.mixed).toEqual(['native']);
    expect(mobile.lostLegacyVeto).toEqual(['native']);
  });
});

test('ordinary offline compiler target precedence remains unchanged', () => {
  withFixtureRoot((root) => {
    registerLiveModelResolver((id, provider) =>
      id === 'verified-medium-fixture'
        ? {
            id,
            provider,
            name: id,
            contextWindow: 131_072,
            contextVerified: true,
            maxOutputTokens: 16_384,
            costPerMInputTokens: 0,
            costPerMOutputTokens: 0,
            canReason: true,
            supportsAttachments: false,
            supportsStreaming: true,
          }
        : undefined,
    );
    try {
      const compile = (prompt: string, target?: string) =>
        compilePrompt({
          role: 'manager',
          provider: 'openai',
          model: 'verified-medium-fixture',
          requireVerifiedContextWindow: true,
          workingDirectory: root,
          taskContract: createTaskContract(prompt),
          skillSelection: target === undefined ? {} : { targetMedium: target },
        }).manifest.targetMedium;
      expect(compile(single)).toBe('web');
      expect(compile(ambiguous)).toBeUndefined();
      expect(compile(single, 'native')).toBe('native');
      expect(compile(single, 'any')).toBe('any');
      // Nullish explicit precedence intentionally differs from truthiness.
      expect(compile(single, '')).toBeUndefined();
    } finally {
      registerLiveModelResolver(() => undefined);
    }
  });
});
