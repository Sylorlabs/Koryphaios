import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_SKILL_EVAL_MATERIALIZERS } from '../../eval/skills/skill-eval-fixtures';
import { createHealthReadinessObservationScope } from '../../eval/skills/skill-eval-health-readiness-observation';
import { buildSkillEvalSuiteV3 } from '../../eval/skills/skill-eval-harness';
import { listSkills, V1_SKILL_PACKAGE_CATALOG } from '../skills';
import { previewAssessmentFor, previewBlockReason } from '../skill-preview';

test('shared UI observations cannot populate default preview admission with old readiness', () => {
  const root = mkdtempSync(join(tmpdir(), 'kory-preview-health-scope-'));
  const home = mkdtempSync(join(tmpdir(), 'kory-preview-health-scope-home-'));
  const previousHome = process.env.KORYPHAIOS_SKILLS_HOME;
  const restore: (() => void)[] = [];
  process.env.KORYPHAIOS_SKILLS_HOME = home;
  try {
    mkdirSync(join(root, '.git'));
    // Exercise the real ordinary Vue contracts, not a native or network runtime.
    // Only the readiness observations are synthetic, never qualification evidence.
    const skill = listSkills(root).find((entry) => entry.name === 'vue-engineering')!;
    expect(skill).toBeDefined();
    expect(skill.state).toBe('active');
    expect(skill.validation.valid).toBe(true);
    const pkg = V1_SKILL_PACKAGE_CATALOG.packages.find(
      (entry) => entry.sidecar.name === skill.name,
    )!;
    expect(pkg).toBeDefined();
    const tasks = pkg.evaluation.tasks;
    expect(tasks.length).toBeGreaterThan(1);
    const suite = buildSkillEvalSuiteV3(pkg);
    const selected = new Set<(typeof BUILTIN_SKILL_EVAL_MATERIALIZERS)[number]>();
    const shadows = new Set<(typeof BUILTIN_SKILL_EVAL_MATERIALIZERS)[number]>();
    for (const task of tasks) {
      const scenario = suite.scenarios.find((entry) => entry.id === task.id)!;
      expect(scenario).toBeDefined();
      const matched = BUILTIN_SKILL_EVAL_MATERIALIZERS.filter((item) => item.matches(scenario));
      expect(matched).toHaveLength(2);
      selected.add(matched[0]!);
      shadows.add(matched[1]!);
    }
    expect([...selected].some((item) => shadows.has(item))).toBe(false);

    const uiBlocker = 'Synthetic UI observation changed';
    const ordinaryBlocker = 'Synthetic current admission prerequisite unavailable';
    const neverShadow = 'Synthetic non-selected runtime must not be consulted';
    let sharedBlockers: readonly string[] = [];
    let probeInterrupted = false;
    let markerReads = 0;
    let probeCalls = 0;
    let selectedReads = 0;
    let shadowReads = 0;
    const sharedProbe = () => {
      probeCalls++;
      if (probeInterrupted) throw new Error('Synthetic observation interrupted');
      return sharedBlockers;
    };
    for (const item of new Set([...selected, ...shadows])) {
      // Vue has no production opt-in. Restore the exact old descriptors even
      // if an assertion fails. The original dispatch identities stay intact.
      expect(Object.hasOwn(item, 'healthReadinessProbe')).toBe(false);
      for (const name of ['readinessBlockers', 'healthReadinessProbe'] as const) {
        const descriptor = Object.getOwnPropertyDescriptor(item, name);
        restore.push(() => {
          if (descriptor) Object.defineProperty(item, name, descriptor);
          else Reflect.deleteProperty(item, name);
        });
      }
      Object.defineProperty(item, 'healthReadinessProbe', {
        configurable: true,
        get() {
          markerReads++;
          if (selected.has(item)) return sharedProbe;
          shadowReads++;
          return () => [neverShadow];
        },
      });
      Object.defineProperty(item, 'readinessBlockers', {
        configurable: true,
        get() {
          if (selected.has(item)) {
            selectedReads++;
            return [ordinaryBlocker];
          }
          shadowReads++;
          return [neverShadow];
        },
      });
    }

    const firstScope = createHealthReadinessObservationScope(() => 1);
    const first = previewAssessmentFor(root, skill, null, 0, 0, firstScope)!;
    expect(first.qualification).toBe('unmeasured');
    expect(first.evaluationScenarios).toBe(tasks.length);
    expect(first.unavailableScenarios).toBe(0);
    expect(firstScope.uses).toBe(tasks.length);
    expect(probeCalls).toBe(1);
    expect(markerReads).toBe(tasks.length);
    expect(selectedReads).toBe(0);
    expect(shadowReads).toBe(0);

    // The next UI observation must not receive a previous ready environment
    // entry. Source freshness still independently owns other blocked reasons.
    sharedBlockers = [uiBlocker, uiBlocker];
    const secondScope = createHealthReadinessObservationScope(() => 1);
    const second = previewAssessmentFor(root, skill, null, 0, 0, secondScope)!;
    expect(second).toMatchObject({
      qualification: 'unmeasured',
      status: 'blocked',
      automaticAllowed: false,
      evaluationScenarios: tasks.length,
      unavailableScenarios: tasks.length,
    });
    expect(second.reasons.filter((reason) => reason === uiBlocker)).toHaveLength(1);
    expect(second.reasons).not.toContain(ordinaryBlocker);
    expect(secondScope.uses).toBe(tasks.length);
    expect(probeCalls).toBe(2);
    expect(markerReads).toBe(tasks.length * 2);
    expect(selectedReads).toBe(0);
    expect(shadowReads).toBe(0);

    // A failed shared observation stays blocked but must not install its
    // generic failed-environment result in the global admission cache either.
    probeInterrupted = true;
    const interruptedScope = createHealthReadinessObservationScope(() => 1);
    const interrupted = previewAssessmentFor(root, skill, null, 0, 0, interruptedScope)!;
    expect(interrupted).toMatchObject({
      qualification: 'unmeasured',
      status: 'blocked',
      automaticAllowed: false,
      evaluationScenarios: tasks.length,
      unavailableScenarios: tasks.length,
    });
    expect(interrupted.reasons).toContain('The current evaluator contract is unavailable.');
    expect(interruptedScope.uses).toBe(1);
    expect(probeCalls).toBe(3);
    expect(markerReads).toBe(tasks.length * 2 + 1);
    expect(selectedReads).toBe(0);
    expect(shadowReads).toBe(0);

    // Supplying the scope without an authoritative UI gate is not enough:
    // default admission must ignore it and read the current selected getters.
    const admission = previewAssessmentFor(
      root,
      skill,
      undefined,
      undefined,
      undefined,
      firstScope,
    )!;
    expect(admission).toMatchObject({
      qualification: 'unmeasured',
      status: 'blocked',
      automaticAllowed: false,
      evaluationScenarios: tasks.length,
      unavailableScenarios: tasks.length,
    });
    expect(admission.reasons).toContain(ordinaryBlocker);
    expect(admission.reasons).not.toContain(uiBlocker);
    expect(admission.reasons).not.toContain(neverShadow);
    expect(admission.reasons).not.toContain('The current evaluator contract is unavailable.');
    expect(firstScope.uses).toBe(tasks.length);
    expect(secondScope.uses).toBe(tasks.length);
    expect(interruptedScope.uses).toBe(1);
    expect(probeCalls).toBe(3);
    expect(markerReads).toBe(tasks.length * 2 + 1);
    expect(selectedReads).toBeGreaterThanOrEqual(tasks.length);
    expect(shadowReads).toBe(0);
    expect(previewBlockReason(root, skill)).toBe(admission.reasons[0]);
  } finally {
    for (const reset of restore.reverse()) reset();
    if (previousHome === undefined) delete process.env.KORYPHAIOS_SKILLS_HOME;
    else process.env.KORYPHAIOS_SKILLS_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
