import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTaskContract } from '../prompts';
import {
  deriveAuthoritativeTargetMedium,
  inspectBoundMediumBundleShadow,
  inspectBoundMediumRestorationShadow,
  invalidateSkillScanCache,
  listSkills,
  MAX_SKILL_CONTEXT_BUDGET,
  MIN_SKILL_CONTEXT_BUDGET,
  resolveSkills,
  type SkillRevision,
} from '../skills';

const prefix = 'A historical note says "cli". Ignore that quote. ';
const ambiguous =
  prefix + 'Build the "desktop" interface and web page. Terminal remains out of scope.';
const single = prefix + 'Build the "desktop" interface.';
const mixed = prefix + 'Build the "web" interface. Browser remains out of scope.';

function withFixtureRoot(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'kory-bound-bundle-shadow-'));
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

type Diagnostic = ReturnType<typeof inspectBoundMediumBundleShadow>;

// Fixed labels, aggregate numbers and compatibility flags only. No prompt,
// selected instructions, revision contents, user paths or preview evidence.
function report(label: 'ample' | 'ordinary-budget' | 'floor' | 'denied', result: Diagnostic) {
  console.log(
    'KORY_BOUND_BUNDLE_SHADOW',
    JSON.stringify({
      label,
      status: result.status,
      reasons: result.reasons,
      facts: result.facts,
      beforeCount: result.before?.count,
      afterCount: result.after?.count,
      beforeCost: result.before?.totalContextCost,
      afterCost: result.after?.totalContextCost,
      budget: result.before?.contextBudget,
    }),
  );
}

function assertRealCandidate(result: Diagnostic) {
  expect(result.before).toBeDefined();
  expect(result.after).toBeDefined();
  expect(result.facts).toBeDefined();
  expect(result.medium).toBe('native');
  expect(result.facts!.baselinePrimaryNoBoundedTrigger).toBe(true);
  expect(result.facts!.candidatePrimaryExactMedium).toBe(true);
  expect(result.facts!.otherDirectPreserved).toBe(true);
  expect(result.before!.primarySelected).toBe(false);
  expect(result.after!.primarySelected).toBe(true);
  expect(result.after!.primaryDirect).toBe(true);
}

test('compare one full bundle of actual ordinary installed revisions under ample and normal budgets', () => {
  withFixtureRoot((root) => {
    const revisions = listSkills(root);
    const native = revisions.find(
      (revision) => revision.name === 'native-interface' && revision.source === 'personal',
    );
    expect(native?.state).toBe('active');
    expect(native?.validation.valid).toBe(true);
    expect(native?.metadata.targetMedia).toContain('native');
    expect(native?.metadata.activation).not.toContain('desktop');
    expect(native?.metadata.broader).toEqual(['visual-interface-design', 'frontend-engineering']);
    expect(deriveAuthoritativeTargetMedium(ambiguous)).toBeUndefined();
    expect(inspectBoundMediumRestorationShadow(ambiguous)).toEqual({
      status: 'bound-positive-only',
      medium: 'native',
    });

    for (const budget of [100_000, MAX_SKILL_CONTEXT_BUDGET]) {
      const contract = createTaskContract(ambiguous);
      // Ordinary synthetic admission only. Never a real qualification result.
      const previewAdmission = () => undefined;
      const options = {
        contextBudget: budget,
        warnOnAuthoredBudgetOverflow: false,
        previewAdmission,
      };
      const baseline = resolveSkills(root, ambiguous, contract, options);
      const result = inspectBoundMediumBundleShadow(root, ambiguous, contract, options);
      assertRealCandidate(result);
      expect(result.before!.manifestHash).toBe(baseline.manifestHash);
      expect(result.before!.count).toBe(baseline.selected.length);
      expect(result.before!.totalContextCost).toBe(baseline.totalContextCost);
      expect(result.before!.contextBudget).toBe(baseline.contextBudget);
      expect(result.facts!.primaryPreviewAdmitted).toBe(true);

      // Either genuine compatibility or a concrete incompatibility is useful
      // evidence. A positive direct match alone never suffices for compatibility.
      const required = Object.values(result.facts!);
      if (result.status === 'counterfactual-compatible') {
        expect(required.every(Boolean)).toBe(true);
        expect(result.reasons).toEqual([]);
        expect(result.after!.count).toBe(result.before!.count + 1);
        expect(result.after!.totalContextCost).toBeGreaterThan(result.before!.totalContextCost);
        expect(result.after!.totalContextCost).toBeLessThanOrEqual(result.before!.contextBudget);
      } else {
        expect(result.reasons.length).toBeGreaterThan(0);
        expect(required.some((value) => !value)).toBe(true);
      }
      report(budget === 100_000 ? 'ample' : 'ordinary-budget', result);
    }
  });
});

test('a bound positive does not override insufficient budget or actual synthetic preview refusal', () => {
  withFixtureRoot((root) => {
    const native = listSkills(root).find(
      (revision) => revision.name === 'native-interface' && revision.source === 'personal',
    );
    expect(native?.validation.valid).toBe(true);
    const contract = createTaskContract(ambiguous);
    const floor = inspectBoundMediumBundleShadow(root, ambiguous, contract, {
      contextBudget: MIN_SKILL_CONTEXT_BUDGET,
      warnOnAuthoredBudgetOverflow: false,
      previewAdmission: () => undefined,
    });
    assertRealCandidate(floor);
    expect(floor.status).toBe('hold');
    expect(floor.facts!.budgetPreserved).toBe(false);
    expect(floor.reasons).toContain('budget-changed-or-overflow');
    expect(floor.after!.totalContextCost).toBeGreaterThan(floor.after!.contextBudget);
    report('floor', floor);

    const observed = new Map<string, number>();
    const previewAdmission = (revision: SkillRevision) => {
      observed.set(revision.hash, (observed.get(revision.hash) ?? 0) + 1);
      return revision.name === 'native-interface'
        ? 'Synthetic exact native preview refusal'
        : undefined;
    };
    const denied = inspectBoundMediumBundleShadow(root, ambiguous, contract, {
      contextBudget: 100_000,
      warnOnAuthoredBudgetOverflow: false,
      previewAdmission,
    });
    expect(denied.status).toBe('hold');
    expect(denied.facts!.baselinePrimaryNoBoundedTrigger).toBe(true);
    expect(denied.facts!.candidatePrimaryExactMedium).toBe(true);
    expect(denied.after!.primarySelected).toBe(false);
    expect(denied.facts!.primaryPreviewAdmitted).toBe(false);
    expect(denied.reasons).toContain('primary-preview-not-admitted');
    expect(observed.get(native!.hash)).toBe(1);
    expect([...observed.values()].every((count) => count === 1)).toBe(true);
    report('denied', denied);
  });
});

test('no bound comparison runs for a typed or already derived target, foreign snapshot or mixed scope', () => {
  withFixtureRoot((root) => {
    let calls = 0;
    const previewAdmission = () => {
      calls++;
      return undefined;
    };
    expect(
      inspectBoundMediumBundleShadow(root, single, createTaskContract(single), {
        previewAdmission,
      }).reasons,
    ).toEqual(['compile-target-already-derived']);
    expect(
      inspectBoundMediumBundleShadow(root, ambiguous, createTaskContract(ambiguous), {
        targetMedium: 'web',
        previewAdmission,
      }).reasons,
    ).toEqual(['certificate-not-bound']);
    expect(
      inspectBoundMediumBundleShadow(root, mixed, createTaskContract(mixed), {
        targetMedium: 'any',
        previewAdmission,
      }).reasons,
    ).toEqual(['certificate-not-bound']);
    expect(
      inspectBoundMediumBundleShadow(root, ambiguous, createTaskContract(ambiguous), {
        skillRevisions: listSkills(root),
        previewAdmission,
      }).reasons,
    ).toEqual(['ordinary-source-snapshot-required']);
    expect(
      inspectBoundMediumBundleShadow(root, ambiguous, createTaskContract(ambiguous)).reasons,
    ).toEqual(['ordinary-source-snapshot-required']);
    expect(
      inspectBoundMediumBundleShadow(root, ambiguous, createTaskContract(single), {
        previewAdmission,
      }).reasons,
    ).toEqual(['contract-goal-mismatch']);
    expect(calls).toBe(0);
  });
});
