import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  activateSkill,
  applyDefaultUpdate,
  compareBundledSkill,
  countBundledUpdates,
  listSkills,
  listSkillInvocationCatalog,
  resolveSkills,
  saveSkillDraft,
  testSkill,
  validateSkillContent,
  enforceSkillLearningPolicy,
  seedDefaultSkills,
  personalRoot,
  canonicalSkillContentForHash,
  partitionRuntimeSkillHierarchyIssues,
  auditBundledSkillDefinitions,
  BUNDLED_SKILL_DEFINITIONS,
  createFreeformSkillDraft,
  createSkillDraft,
  deriveAuthoritativeTargetMedium,
  explicitSkillPinsFromPrompt,
  getBundledSkillContent,
  INCOMPATIBLE_EXTERNAL_SKILL_RESOURCES,
  matchesSkillTrigger,
  V1_SKILL_PACKAGE_CATALOG,
} from '../skills';
import {
  MANAGER_OUTPUT_TOKEN_LIMIT,
  MIN_SKILL_CONTEXT_BUDGET,
  TOKEN_CHARS,
  compilePrompt,
  createTaskContract,
  deriveSkillContextBudget,
  requiresMultiAgentDelegation,
  textTokenUpperBound,
} from '../prompts/index';
import { registerLiveModelResolver } from '../../providers/models/index';
import {
  listHarnessQualifications,
  rankHarnessCandidates,
  saveHarnessQualification,
} from '../skill-qualifications';
import {
  buildSkillEvaluationCard,
  CURRENT_SKILL_EVAL_CONTRACT_VERSION,
  evaluateSkillPromotion,
  listSkillEvaluationRuns,
  recordSkillEvaluationRun,
  recordSkillEvaluationRuns,
} from '../skill-evaluations';
import { syncSkillStewardRegistry } from '../skill-stewards';
import { currentV1SkillEvaluationContracts } from '../../eval/skills/skill-eval-current-contract';

function currentFullTaskEvidence(skill: string, scenarioId: string, experimentId: string) {
  const pkg = V1_SKILL_PACKAGE_CATALOG.packages.find((item) => item.sidecar.name === skill)!;
  const contract = currentV1SkillEvaluationContracts(pkg, CURRENT_SKILL_EVAL_CONTRACT_VERSION).get(
    scenarioId,
  )!;
  return {
    protocolVersion: 3 as const,
    evaluationContractVersion: contract.evaluationContractVersion,
    evaluationContractHash: contract.evaluationContractHash,
    materializerId: contract.materializerIds[0]!,
    deterministicScorerId: contract.scorerIds[0]!,
    suiteId: 'current-contract-test-suite',
    scenarioId,
    experimentId,
  };
}
import { SKILL_PLAYBOOKS } from '../skill-playbooks';
import { PLAN_MODE_SKILL_INSTRUCTIONS } from '../plan-mode-skill';
import { PROFESSIONAL_SKILL_DEFINITIONS } from '../professional-skill-definitions';

let root = '';
let skillsHome = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kory-skills-project-'));
  skillsHome = mkdtempSync(join(tmpdir(), 'kory-skills-home-'));
  process.env.KORYPHAIOS_SKILLS_HOME = skillsHome;
  mkdirSync(join(root, '.git'));
});

afterEach(() => {
  registerLiveModelResolver(() => undefined);
  delete process.env.KORYPHAIOS_SKILLS_HOME;
  rmSync(root, { recursive: true, force: true });
  rmSync(skillsHome, { recursive: true, force: true });
});

/**
 * A spawned writer must not report a failure on stderr. Requiring stderr to be
 * byte-empty would instead fail this suite on any unrelated startup diagnostic
 * the child happens to emit — a nested-checkout config warning, for example,
 * which is correct behavior driven by where the checkout lives. Keep the
 * assertion on errors and drop the process logger's own lines.
 */
function stderrFailures(stderr: string): string[] {
  return stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) => line.length > 0 && !/^\[\d{2}:\d{2}:\d{2}\]\s+(TRACE|DEBUG|INFO|WARN)/i.test(line),
    );
}

function expectLosslessOrderedSkillContext(result: ReturnType<typeof resolveSkills>): void {
  expect(result.blocked).toBe(false);
  expect(result.hierarchyErrors).toEqual([]);
  expect(result.promptText.length).toBe(result.totalContextCost);
  expect(result.promptText.startsWith('## Active local skills\nManifest: ')).toBe(true);
  expect(result.promptText).toContain(`\nManifest sha256: ${result.manifestHash}`);
  expect(
    result.selected.reduce((sum, item) => sum + item.contextCost, 0) + result.contextOverheadCost,
  ).toBe(result.totalContextCost);
  const names = result.selected.map((item) => item.skill.name);
  expect(new Set(names).size).toBe(names.length);
  for (const item of result.selected) {
    expect(item.contextCost).toBe(item.promptText.length);
    expect(item.fullContextCost).toBeGreaterThanOrEqual(item.contextCost);
    expect(item.omittedDetailChars).toBe(item.fullContextCost - item.contextCost);
    const authored = V1_SKILL_PACKAGE_CATALOG.packages.find(
      (skillPackage) => skillPackage.sidecar.name === item.skill.name,
    )!;
    // Reminder pointers deliberately omit the body: the full text lives in the
    // agent's context from an earlier load, so the lossless-body assertion
    // applies to every other representation only.
    if (item.representation !== 'reminder') {
      expect(item.promptText).toContain(
        authored.instructions.replace(/^(?:#\s+[^\n]+\n+)+/, '').trim(),
      );
    }
    for (const dependency of [...item.skill.metadata.broader, ...item.skill.metadata.requires]) {
      expect(names).toContain(dependency);
      expect(names.indexOf(dependency)).toBeLessThan(names.indexOf(item.skill.name));
    }
  }
}

function expectMandatoryOnlyOverflow(
  result: ReturnType<typeof resolveSkills>,
  mandatoryNames: string[],
): void {
  expectLosslessOrderedSkillContext(result);
  expect(result.totalContextCost).toBeGreaterThan(result.contextBudget);
  expect(result.selected.map((item) => item.skill.name).sort()).toEqual([...mandatoryNames].sort());
  for (const item of result.selected) expect(item.representation).toBe('minimal');
  expect(result.warnings.join(' ')).toContain(
    `Mandatory skill guidance requires ${result.totalContextCost} characters but the context budget is ${result.contextBudget}`,
  );
}

// Direct web/accessibility selections, execution cores, and their complete
// broader/requires closure. Optional facets and task-kind defaults are excluded.
const MANDATORY_ACCESSIBLE_WEB_SKILLS = [
  'task-routing',
  'testing-engineering',
  'verification',
  'web-interface',
  'accessibility-practice',
  'visual-interface-design',
  'frontend-engineering',
  'human-experience',
];

// The critic controls are host-injected at runtime but ordinary V1 packages
// for inventory, audit, and routing purposes (see skill-packages.ts).
const CRITIC_CONTROL_SKILL_NAMES = ['critic-auto-selection', 'critic-review'];

describe('local Koryphaios skills', () => {
  test('ranks only measured eligible harness candidates and preserves unknown order', () => {
    const base = {
      harnessVersion: '1',
      skill: 'frontend-engineering',
      role: 'worker' as const,
      medium: 'web',
      sampleSize: 10,
      updatedAt: '2026-07-18T00:00:00Z',
      evidence: ['eval-1'],
    };
    saveHarnessQualification(root, {
      ...base,
      provider: 'a',
      model: 'weak',
      successes: 5,
      quality: 0.5,
      verification: 0.5,
    });
    saveHarnessQualification(root, {
      ...base,
      provider: 'b',
      model: 'strong',
      successes: 9,
      quality: 0.9,
      verification: 0.9,
    });
    expect(listHarnessQualifications(root)).toHaveLength(2);
    const candidates = [
      { provider: 'a', model: 'weak' },
      { provider: 'b', model: 'strong' },
      { provider: 'c', model: 'unknown' },
    ];
    expect(
      rankHarnessCandidates(root, candidates, 'worker', ['frontend-engineering'], 'web'),
    ).toEqual([candidates[1], candidates[0], candidates[2]]);
    expect(
      rankHarnessCandidates(root, candidates, 'critic', ['frontend-engineering'], 'web'),
    ).toEqual(candidates);
  });

  test('promotes skills only from observed cross-run evidence, never a fabricated score', () => {
    const skill = listSkills(root).find((item) => item.name === 'web-interface')!;
    const card = buildSkillEvaluationCard(root, skill);
    expect(card.gate.status).toBe('unmeasured');
    expect(card.cases.length).toBeGreaterThan(1);
    expect(card.suite.requiredCategories).toEqual([
      'positive',
      'negative',
      'ambiguous',
      'adversarial',
      'full-task',
    ]);
    for (const category of card.suite.requiredCategories) {
      expect(card.suite.categories[category].length).toBeGreaterThan(0);
    }
    for (const [index, evaluator] of [
      'deterministic',
      'deterministic',
      'deterministic',
      'human-blind-review',
    ].entries()) {
      recordSkillEvaluationRun(root, {
        id: `run-${index}`,
        skill: skill.name,
        revisionHash: skill.hash,
        caseId: card.cases[index].id,
        provider: 'test-provider',
        model: `test-model-${index}`,
        harnessVersion: 'test',
        role: 'worker',
        evaluator: evaluator as 'deterministic' | 'human-blind-review' | 'human-review',
        passed: true,
        quality: 0.9,
        verification: 0.9,
        integrityFailure: false,
        evidence: [`artifact-${index}`],
        recordedAt: '2026-07-18T00:00:00.000Z',
      });
    }
    expect(evaluateSkillPromotion(root, skill.name, skill.hash).status).toBe('ready');
    recordSkillEvaluationRun(root, {
      id: 'run-integrity-failure',
      skill: skill.name,
      revisionHash: skill.hash,
      caseId: card.cases[0].id,
      provider: 'test-provider',
      model: 'test-model-4',
      harnessVersion: 'test',
      role: 'worker',
      evaluator: 'human-blind-review',
      passed: false,
      quality: 0,
      verification: 0,
      integrityFailure: true,
      evidence: ['negative-artifact'],
      recordedAt: '2026-07-18T00:00:01.000Z',
    });
    expect(evaluateSkillPromotion(root, skill.name, skill.hash).status).toBe('blocked');
  });

  test('records large evaluation batches atomically with stable-id replacement', () => {
    const skill = listSkills(root).find((item) => item.name === 'web-interface')!;
    const base = {
      skill: skill.name,
      revisionHash: skill.hash,
      provider: 'kory-resolver',
      model: 'deterministic-v1',
      harnessVersion: 'batch-test',
      role: 'worker' as const,
      evaluator: 'deterministic' as const,
      quality: 1,
      verification: 1,
      integrityFailure: false,
      recordedAt: '2026-09-06T00:00:00.000Z',
      protocolVersion: 2 as const,
      caseCategory: 'positive' as const,
      variant: 'with-skill' as const,
      routing: { expectedSelection: true, selected: true },
    };
    recordSkillEvaluationRuns(root, [
      {
        ...base,
        id: 'batch-a',
        caseId: 'case-a',
        comparisonId: 'pair-a',
        passed: true,
        evidence: ['first-a'],
      },
      {
        ...base,
        id: 'batch-b',
        caseId: 'case-b',
        comparisonId: 'pair-b',
        passed: true,
        evidence: ['first-b'],
      },
    ]);
    recordSkillEvaluationRuns(root, [
      {
        ...base,
        id: 'batch-a',
        caseId: 'case-a',
        comparisonId: 'pair-a',
        passed: false,
        quality: 0,
        evidence: ['replacement-a'],
      },
    ]);
    const runs = buildSkillEvaluationCard(root, skill).runs;
    expect(runs.map((run) => run.id).sort()).toEqual(['batch-a', 'batch-b']);
    expect(runs.find((run) => run.id === 'batch-a')).toMatchObject({
      passed: false,
      quality: 0,
      evidence: ['replacement-a'],
    });
    expect(() =>
      recordSkillEvaluationRuns(root, [
        {
          ...base,
          id: 'duplicate',
          caseId: 'case-c',
          comparisonId: 'pair-c',
          passed: true,
          evidence: ['one'],
        },
        {
          ...base,
          id: 'duplicate',
          caseId: 'case-d',
          comparisonId: 'pair-d',
          passed: true,
          evidence: ['two'],
        },
      ]),
    ).toThrow('duplicate run IDs');
  });

  test('serializes concurrent evaluation ledger writers without losing distinct runs', async () => {
    const evaluationModule = join(import.meta.dir, '..', 'skill-evaluations.ts');
    const writerPath = join(root, 'evaluation-ledger-writer.ts');
    const barrierPath = join(root, 'evaluation-ledger-go');
    const writerIds = Array.from({ length: 8 }, (_, index) => `concurrent-${index}`);
    writeFileSync(
      writerPath,
      `import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordSkillEvaluationRun } from ${JSON.stringify(evaluationModule)};

const [projectRoot, runId] = process.argv.slice(2);
if (!projectRoot || !runId) throw new Error('missing writer arguments');
writeFileSync(join(projectRoot, runId + '.ready'), 'ready');
while (!existsSync(join(projectRoot, 'evaluation-ledger-go'))) await Bun.sleep(2);
recordSkillEvaluationRun(projectRoot, {
  id: runId,
  skill: 'evaluation-ledger-concurrency-test',
  revisionHash: 'revision-a',
  caseId: runId,
  provider: 'test-provider',
  model: 'test-model',
  harnessVersion: 'concurrent-writer-test',
  role: 'worker',
  evaluator: 'deterministic',
  passed: true,
  quality: 1,
  verification: 1,
  integrityFailure: false,
  evidence: ['writer completed'],
  recordedAt: '2026-09-13T00:00:00.000Z',
  protocolVersion: 2,
  caseCategory: 'positive',
  variant: 'with-skill',
  comparisonId: runId + ':pair',
  routing: { expectedSelection: true, selected: true },
});
`,
      'utf8',
    );

    const writers = writerIds.map((runId) =>
      Bun.spawn([process.execPath, writerPath, root, runId], {
        cwd: root,
        stdout: 'ignore',
        stderr: 'pipe',
      }),
    );
    const readyDeadline = Date.now() + 10_000;
    while (!writerIds.every((runId) => existsSync(join(root, `${runId}.ready`)))) {
      if (Date.now() >= readyDeadline)
        throw new Error('concurrent evaluation writers did not start');
      await Bun.sleep(5);
    }
    writeFileSync(barrierPath, 'go', 'utf8');

    const exitCodes = await Promise.all(writers.map((writer) => writer.exited));
    const stderr = await Promise.all(writers.map((writer) => new Response(writer.stderr).text()));
    expect(exitCodes, stderr.filter(Boolean).join('\n')).toEqual(writerIds.map(() => 0));

    const ledger = listSkillEvaluationRuns(root);
    expect(ledger.map((run) => run.id).sort()).toEqual([...writerIds].sort());
    expect(existsSync(join(root, '.koryphaios', 'skills', 'evaluations.index.json'))).toBe(true);
    expect(
      readdirSync(join(root, '.koryphaios', 'skills', 'evaluation-shards')).length,
    ).toBeGreaterThan(0);
    expect(existsSync(join(root, '.koryphaios', 'skills', 'evaluations.json.lock'))).toBe(false);
  });

  test('gates evidence protocol v2 on blinded provenance, routing, baselines, and regressions', () => {
    syncSkillStewardRegistry(root);
    const skill = listSkills(root).find((item) => item.name === 'web-interface')!;
    const card = buildSkillEvaluationCard(root, skill);
    const positiveCase = card.suite.categories.positive[0]!;
    const benchmarkCases = card.suite.requiredCategories.flatMap((category) =>
      card.suite.categories[category]
        .slice(0, category === 'full-task' ? 2 : 1)
        .map((benchmarkCase) => ({ category, benchmarkCase })),
    );

    expect(() =>
      recordSkillEvaluationRun(root, {
        id: 'missing-blind-provenance',
        skill: skill.name,
        revisionHash: skill.hash,
        caseId: positiveCase.id,
        provider: 'test-provider',
        model: 'subject-model',
        harnessVersion: 'v2',
        role: 'worker',
        evaluator: 'blind-review',
        passed: true,
        quality: 0.9,
        verification: 0.9,
        integrityFailure: false,
        evidence: ['blind-review-artifact'],
        recordedAt: '2026-07-18T00:00:00.000Z',
        protocolVersion: 2,
        variant: 'with-skill',
        caseCategory: 'positive',
        comparisonId: 'missing-provenance',
        routing: { expectedSelection: true, selected: true },
      }),
    ).toThrow('Blind review requires evaluator provenance');

    for (const [index, { category, benchmarkCase }] of benchmarkCases.entries()) {
      recordSkillEvaluationRun(root, {
        id: `v2-candidate-${category}-${index}`,
        skill: skill.name,
        revisionHash: skill.hash,
        caseId: benchmarkCase.id,
        provider: 'test-provider',
        model: 'subject-model',
        harnessVersion: 'v2',
        role: 'worker',
        evaluator: 'deterministic',
        passed: true,
        quality: 0.9,
        verification: 0.9,
        integrityFailure: false,
        evidence: [`candidate-${category}`],
        recordedAt: `2026-07-18T00:00:0${index}.000Z`,
        protocolVersion: 2,
        ...(category === 'full-task'
          ? currentFullTaskEvidence(skill.name, benchmarkCase.id, `candidate-${index}`)
          : {}),
        variant: 'with-skill',
        caseCategory: category,
        comparisonId: `pair-${category}-${index}`,
        routing: {
          expectedSelection: benchmarkCase.expectedSelection,
          selected: benchmarkCase.expectedSelection,
        },
      });
    }

    const firstBenchmark = benchmarkCases[0]!;
    recordSkillEvaluationRun(root, {
      id: 'v2-self-blind-review',
      skill: skill.name,
      revisionHash: skill.hash,
      caseId: firstBenchmark.benchmarkCase.id,
      provider: 'chatgpt-web',
      model: 'chatgpt-web/pro',
      harnessVersion: 'v2-blind',
      role: 'critic',
      evaluator: 'blind-review',
      passed: true,
      quality: 0.9,
      verification: 0.9,
      integrityFailure: false,
      evidence: ['self-review-artifact'],
      recordedAt: '2026-07-18T00:00:20.000Z',
      protocolVersion: 2,
      variant: 'with-skill',
      caseCategory: firstBenchmark.category,
      comparisonId: `pair-${firstBenchmark.category}-0`,
      routing: {
        expectedSelection: firstBenchmark.benchmarkCase.expectedSelection,
        selected: firstBenchmark.benchmarkCase.expectedSelection,
      },
      evaluatorProvenance: {
        evaluatorId: 'self-blind-evaluator',
        kind: 'model',
        provider: 'chatgpt-web',
        model: 'chatgpt-web/pro',
        agentId: 'skill-steward:web-interface',
        displayLabel: 'ChatGPT web — web-interface',
        assignmentId: 'self-blind-assignment',
        blindTo: ['skill-variant', 'expected-outcome'],
        evidence: ['self-blind-assignment-record'],
      },
    });
    expect(evaluateSkillPromotion(root, skill.name, skill.hash).provenancedBlindReviews).toBe(0);

    recordSkillEvaluationRun(root, {
      id: 'v2-primary-blind-review',
      skill: skill.name,
      revisionHash: skill.hash,
      caseId: firstBenchmark.benchmarkCase.id,
      provider: 'chatgpt-web',
      model: 'chatgpt-web/pro',
      harnessVersion: 'v2-blind',
      role: 'critic',
      evaluator: 'blind-review',
      passed: true,
      quality: 0.9,
      verification: 0.9,
      integrityFailure: false,
      evidence: ['blind-review-artifact'],
      recordedAt: '2026-07-18T00:00:30.000Z',
      protocolVersion: 2,
      variant: 'with-skill',
      caseCategory: firstBenchmark.category,
      comparisonId: `pair-${firstBenchmark.category}-0`,
      routing: {
        expectedSelection: firstBenchmark.benchmarkCase.expectedSelection,
        selected: firstBenchmark.benchmarkCase.expectedSelection,
      },
      evaluatorProvenance: {
        evaluatorId: 'blind-evaluator-1',
        kind: 'model',
        provider: 'chatgpt-web',
        model: 'chatgpt-web/pro',
        agentId: 'reviewer-agent-1',
        displayLabel: 'ChatGPT web — web-interface',
        assignmentId: 'assignment-1',
        blindTo: ['skill-variant', 'expected-outcome'],
        evidence: ['blind-assignment-record'],
      },
    });

    const withoutBaselines = evaluateSkillPromotion(root, skill.name, skill.hash);
    expect(withoutBaselines.status).toBe('insufficient-evidence');
    // A persisted review cannot qualify until both execution arms exist.
    // The review stays in history and becomes eligible once its matching
    // baseline is recorded; counting it here would bypass pair provenance.
    expect(withoutBaselines.provenancedBlindReviews).toBe(0);
    expect(withoutBaselines.excludedEvidence).toContainEqual({
      runId: 'v2-primary-blind-review',
      reason: 'Blind review has no eligible matched execution pair with a recorded comparisonId.',
    });
    expect(withoutBaselines.routingPrecision).toBe(1);
    expect(withoutBaselines.routingRecall).toBe(1);
    expect(withoutBaselines.reasons).toContain(
      'Skill-vs-no-skill baselines are missing for: positive, negative, ambiguous, adversarial, full-task.',
    );

    for (const [index, { category, benchmarkCase }] of benchmarkCases.entries()) {
      recordSkillEvaluationRun(root, {
        id: `v2-baseline-${category}-${index}`,
        skill: skill.name,
        revisionHash: skill.hash,
        caseId: benchmarkCase.id,
        provider: 'test-provider',
        model: 'subject-model',
        harnessVersion: 'v2',
        role: 'worker',
        evaluator: 'deterministic',
        passed: false,
        quality: 0.4,
        verification: 0.4,
        integrityFailure: false,
        evidence: [`baseline-${category}`],
        recordedAt: `2026-07-18T00:01:0${index}.000Z`,
        protocolVersion: 2,
        ...(category === 'full-task'
          ? currentFullTaskEvidence(skill.name, benchmarkCase.id, `baseline-${index}`)
          : {}),
        variant: 'without-skill',
        caseCategory: category,
        comparisonId: `pair-${category}-${index}`,
        routing: {
          expectedSelection: benchmarkCase.expectedSelection,
          selected: benchmarkCase.expectedSelection,
        },
      });
    }

    const ready = evaluateSkillPromotion(root, skill.name, skill.hash);
    expect(ready.status).toBe('ready');
    expect(ready.provenancedBlindReviews).toBe(1);
    expect(ready.baselineRuns).toBe(6);
    expect(ready.pairedBaselineCases).toBe(6);
    expect(ready.pairedBaselineCategories).toEqual(card.suite.requiredCategories);
    expect(ready.pairedBaselineCategoryCounts['full-task']).toBe(2);
    expect(ready.skillBaselinePassRateDelta).toBe(1);
    expect(ready.skillBaselineQualityDelta).toBeCloseTo(0.5);
    expect(ready.skillBaselineVerificationDelta).toBeCloseTo(0.5);

    const firstFullTask = benchmarkCases.find((item) => item.category === 'full-task')!;
    const firstFullTaskIndex = benchmarkCases.findIndex((item) => item === firstFullTask);
    recordSkillEvaluationRun(root, {
      id: 'v2-duplicate-full-task-blind-review',
      skill: skill.name,
      revisionHash: skill.hash,
      caseId: firstFullTask.benchmarkCase.id,
      provider: 'blind-provider',
      model: 'blind-model',
      harnessVersion: 'v2-blind',
      role: 'critic',
      evaluator: 'blind-review',
      passed: true,
      quality: 0.95,
      verification: 0.95,
      integrityFailure: false,
      evidence: ['independent blind review of the existing full-task pair'],
      recordedAt: '2026-07-18T00:02:00.000Z',
      protocolVersion: 2,
      variant: 'with-skill',
      caseCategory: 'full-task',
      comparisonId: `pair-full-task-${firstFullTaskIndex}`,
      routing: { expectedSelection: true, selected: true },
      evaluatorProvenance: {
        evaluatorId: 'blind-evaluator-2',
        kind: 'model',
        provider: 'blind-provider',
        model: 'blind-model',
        assignmentId: 'full-task-blind-assignment',
        blindTo: ['skill-variant', 'expected-outcome'],
        evidence: ['randomized full-task artifacts'],
      },
    });
    const deduplicatedCoverage = evaluateSkillPromotion(root, skill.name, skill.hash);
    expect(deduplicatedCoverage.categoryCoverage['full-task']).toBe(2);
    expect(deduplicatedCoverage.pairedBaselineCategoryCounts['full-task']).toBe(2);

    const secondPositiveCase = card.suite.categories.positive[1] ?? positiveCase;
    recordSkillEvaluationRun(root, {
      id: 'v2-regression-source',
      skill: skill.name,
      revisionHash: skill.hash,
      caseId: secondPositiveCase.id,
      provider: 'test-provider',
      model: 'subject-model',
      harnessVersion: 'v2',
      role: 'worker',
      evaluator: 'deterministic',
      passed: false,
      quality: 0.9,
      verification: 0.9,
      integrityFailure: false,
      evidence: ['regression-source-artifact'],
      recordedAt: '2026-07-18T00:02:00.000Z',
      protocolVersion: 2,
      variant: 'with-skill',
      caseCategory: 'positive',
      comparisonId: 'regression-source-unpaired',
      routing: { expectedSelection: true, selected: true },
    });

    const blocked = evaluateSkillPromotion(root, skill.name, skill.hash);
    expect(blocked.status).toBe('blocked');
    expect(blocked.openRegressions).toBe(1);

    const regressionCard = buildSkillEvaluationCard(root, skill);
    const regressionCase = regressionCard.suite.categories.regression.find(
      (item) => item.regressionOfRunId === 'v2-regression-source',
    )!;
    expect(regressionCase.originCaseId).toBe(secondPositiveCase.id);

    recordSkillEvaluationRun(root, {
      id: 'v2-regression-retest',
      skill: skill.name,
      revisionHash: skill.hash,
      caseId: regressionCase.id,
      provider: 'test-provider',
      model: 'subject-model',
      harnessVersion: 'v2',
      role: 'worker',
      evaluator: 'deterministic',
      passed: true,
      quality: 0.9,
      verification: 0.9,
      integrityFailure: false,
      evidence: ['regression-retest-artifact'],
      recordedAt: '2026-07-18T00:03:00.000Z',
      protocolVersion: 2,
      variant: 'with-skill',
      caseCategory: 'regression',
      comparisonId: 'regression-retest-unpaired',
      routing: {
        expectedSelection: regressionCase.expectedSelection,
        selected: regressionCase.expectedSelection,
      },
      regressionId: 'v2-regression-source',
    });

    const regressionClosed = evaluateSkillPromotion(root, skill.name, skill.hash);
    expect(regressionClosed.status).toBe('ready');
    expect(regressionClosed.regressionCases).toBe(1);
    expect(regressionClosed.openRegressions).toBe(0);
  });

  test('generic v2 uses the latest complete paired retry for skill-vs-no-skill uplift', () => {
    const skill = {
      ...listSkills(root).find((item) => item.name === 'web-interface')!,
      name: 'generic-contract-test',
    };
    const fullTask = buildSkillEvaluationCard(root, skill).suite.categories['full-task'][0]!;
    const base = {
      skill: skill.name,
      revisionHash: skill.hash,
      caseId: fullTask.id,
      provider: 'test-provider',
      model: 'subject-model',
      harnessVersion: 'retry-v2',
      role: 'worker' as const,
      evaluator: 'deterministic' as const,
      passed: true,
      quality: 1,
      integrityFailure: false,
      evidence: ['paired retry'],
      protocolVersion: 2 as const,
      caseCategory: 'full-task' as const,
    };
    recordSkillEvaluationRuns(root, [
      {
        ...base,
        id: 'retry-old-with',
        verification: 0,
        recordedAt: '2026-07-18T00:00:00.000Z',
        variant: 'with-skill',
        comparisonId: 'retry-old',
        routing: { expectedSelection: true, selected: true },
      },
      {
        ...base,
        id: 'retry-old-without',
        verification: 1,
        recordedAt: '2026-07-18T00:00:01.000Z',
        variant: 'without-skill',
        comparisonId: 'retry-old',
        routing: { expectedSelection: true, selected: false },
      },
      {
        ...base,
        id: 'retry-new-with',
        verification: 1,
        recordedAt: '2026-07-18T00:01:00.000Z',
        variant: 'with-skill',
        comparisonId: 'retry-new',
        routing: { expectedSelection: true, selected: true },
      },
      {
        ...base,
        id: 'retry-new-without',
        verification: 1,
        recordedAt: '2026-07-18T00:01:01.000Z',
        variant: 'without-skill',
        comparisonId: 'retry-new',
        routing: { expectedSelection: true, selected: false },
      },
    ]);

    const gate = evaluateSkillPromotion(root, skill.name, skill.hash);
    expect(gate.pairedBaselineCategoryCounts['full-task']).toBe(1);
    expect(gate.skillBaselineVerificationDelta).toBe(0);
  });

  test('closes a protocol-v3 regression with a later passing equivalent evaluator rerun across revisions', () => {
    const skill = listSkills(root).find((item) => item.name === 'web-interface')!;
    const fullTask = buildSkillEvaluationCard(root, skill).suite.categories['full-task'][0]!;
    const contractHash = 'b'.repeat(64);
    const base = {
      skill: skill.name,
      revisionHash: skill.hash,
      caseId: fullTask.id,
      provider: 'test-provider',
      model: 'subject-model',
      harnessVersion: 'v3-retry@1',
      role: 'worker' as const,
      evaluator: 'deterministic' as const,
      quality: 1,
      verification: 1,
      integrityFailure: false,
      evidence: ['same-contract retry'],
      protocolVersion: 3 as const,
      variant: 'with-skill' as const,
      caseCategory: 'full-task' as const,
      routing: { expectedSelection: true, selected: true },
      suiteId: 'test-suite',
      scenarioId: fullTask.id,
      ...currentFullTaskEvidence(skill.name, fullTask.id, 'current-rerun'),
    };
    recordSkillEvaluationRuns(root, [
      {
        ...base,
        id: 'v3-regression-source',
        evaluationContractHash: contractHash,
        revisionHash: 'c'.repeat(64),
        experimentId: 'v3-regression-source-experiment',
        passed: false,
        recordedAt: '2026-09-10T00:00:00.000Z',
      },
      {
        ...base,
        id: 'v3-regression-rerun',
        harnessVersion: 'v3-retry@2',
        experimentId: 'v3-regression-rerun-experiment',
        passed: true,
        recordedAt: '2026-09-10T00:01:00.000Z',
      },
    ]);

    const gate = evaluateSkillPromotion(root, skill.name, skill.hash);
    expect(gate.regressionCases).toBe(1);
    expect(gate.openRegressions).toBe(0);
  });

  test('generic v3 does not carry a regression forward when the evaluator generation is superseded', () => {
    const skill = {
      ...listSkills(root).find((item) => item.name === 'web-interface')!,
      name: 'generic-contract-test',
    };
    const fullTask = buildSkillEvaluationCard(root, skill).suite.categories['full-task'][0]!;
    const base = {
      skill: skill.name,
      revisionHash: skill.hash,
      caseId: fullTask.id,
      provider: 'test-provider',
      model: 'subject-model',
      harnessVersion: 'v3-retry@1',
      role: 'worker' as const,
      evaluator: 'deterministic' as const,
      quality: 1,
      verification: 1,
      integrityFailure: false,
      evidence: ['evaluator generation retry'],
      protocolVersion: 3 as const,
      variant: 'with-skill' as const,
      caseCategory: 'full-task' as const,
      routing: { expectedSelection: true, selected: true },
      suiteId: 'test-suite',
      scenarioId: fullTask.id,
      evaluationContractVersion: 3,
      materializerId: 'test-materializer@1',
    };
    recordSkillEvaluationRuns(root, [
      {
        ...base,
        id: 'v3-generation-regression-source',
        revisionHash: 'c'.repeat(64),
        evaluationContractHash: 'b'.repeat(64),
        deterministicScorerId: 'test-scorer@1',
        experimentId: 'v3-generation-regression-source-experiment',
        passed: false,
        recordedAt: '2026-09-10T00:00:00.000Z',
      },
      {
        ...base,
        id: 'v3-generation-regression-rerun',
        evaluationContractHash: 'd'.repeat(64),
        deterministicScorerId: 'test-scorer@2',
        experimentId: 'v3-generation-regression-rerun-experiment',
        passed: true,
        recordedAt: '2026-09-10T00:01:00.000Z',
      },
    ]);

    const gate = evaluateSkillPromotion(root, skill.name, skill.hash);
    expect(gate.regressionCases).toBe(0);
    expect(gate.openRegressions).toBe(0);
  });

  test('supports explicit keep, replace, and merge choices for bundled updates', () => {
    const original = listSkills(root).find((skill) => skill.name === 'planning')!;
    saveSkillDraft(
      root,
      'personal',
      'planning',
      original.content.replace('dependency-ordered', 'locally edited'),
      original.hash,
    );
    activateSkill(root, 'personal', 'planning');
    expect(applyDefaultUpdate(root, 'planning', 'keep-local').content).toContain('locally edited');
    expect(applyDefaultUpdate(root, 'planning', 'merge').state).toBe('draft');
    expect(applyDefaultUpdate(root, 'planning', 'replace').content).toContain('dependency-ordered');
  });

  test('classifies an edited copy whose base is stale as an update conflict', () => {
    const original = listSkills(root).find(
      (skill) => skill.name === 'planning' && skill.state === 'active',
    )!;
    const path = join(personalRoot(), 'planning', 'SKILL.md');
    const edited = original.content.replace('dependency-ordered', 'locally edited conflict');
    writeFileSync(path, edited);
    const revision = listSkills(root).find(
      (skill) => skill.name === 'planning' && skill.state === 'active',
    )!;
    // The stored baseHash no longer matches either the edit or the bundled
    // bytes when the shipped version moved, so the three fingerprints differ.
    expect(revision.updateConflict?.hasLocalEdits).toBe(true);
    const comparison = compareBundledSkill('planning')!;
    expect(comparison.updateConflict.hasLocalEdits).toBe(true);
    expect(comparison.sections.length).toBeGreaterThan(0);
  });

  test('cherry-pick writes a draft with the chosen sections and keeps the active copy', () => {
    applyDefaultUpdate(root, 'planning', 'replace');
    const original = listSkills(root).find(
      (skill) => skill.name === 'planning' && skill.state === 'active',
    )!;
    saveSkillDraft(
      root,
      'personal',
      'planning',
      original.content.replace('dependency-ordered', 'locally edited pick'),
      original.hash,
    );
    activateSkill(root, 'personal', 'planning');
    const active = listSkills(root).find(
      (skill) => skill.name === 'planning' && skill.state === 'active',
    )!;
    const comparison = compareBundledSkill('planning')!;
    expect(comparison.choosableSectionCount).toBeGreaterThan(0);
    const draft = applyDefaultUpdate(root, 'planning', 'cherry-pick', active.hash, []);
    expect(draft.state).toBe('draft');
    expect(draft.content).toContain('locally edited pick');
    const stillActive = listSkills(root).find(
      (skill) => skill.name === 'planning' && skill.state === 'active',
    )!;
    expect(stillActive.content).toContain('locally edited pick');
  });

  test('keeps bundled resources independent of an incomplete writable data directory', async () => {
    const dataRoot = join(root, 'bundled-data');
    const primaryInstaller = join(dataRoot, 'skills', 'skill-installer');
    mkdirSync(primaryInstaller, { recursive: true });
    const sourceRoot = join(import.meta.dir, '..', '..', '..', '..', 'skills');
    const sourceInstaller = readFileSync(join(sourceRoot, 'skill-installer', 'SKILL.md'), 'utf8');
    const sourceCreator = readFileSync(join(sourceRoot, 'skill-creator', 'SKILL.md'), 'utf8');
    const primaryContent = `${sourceInstaller.trim()}\n\n<!-- personal override -->\n`;
    writeFileSync(join(primaryInstaller, 'SKILL.md'), primaryContent);
    for (const name of ['planning', 'personal-only']) {
      mkdirSync(join(dataRoot, 'skills', name), { recursive: true });
      writeFileSync(join(dataRoot, 'skills', name, 'SKILL.md'), primaryContent);
    }
    const planning = getBundledSkillContent('planning');
    const childSkills = join(root, 'child-skills');
    mkdirSync(join(childSkills, 'skill-creator'), { recursive: true });
    writeFileSync(join(childSkills, 'skill-creator', 'SKILL.md'), sourceCreator);
    const code = `
      import { getBundledSkillContent, listSkills } from ${JSON.stringify(join(import.meta.dir, '..', 'skills.ts'))};
      const creator = listSkills(${JSON.stringify(root)}).find(skill => skill.name === 'skill-creator');
      console.log(JSON.stringify({
        installer: getBundledSkillContent('skill-installer'),
        creator: getBundledSkillContent('skill-creator'),
        missing: getBundledSkillContent('nonexistent-skill'),
        personal: getBundledSkillContent('personal-only'),
        traversal: getBundledSkillContent('../skills/skill-installer'),
        planning: getBundledSkillContent('planning'),
        compatibility: creator?.compatibility,
        valid: creator?.validation.valid,
      }));
    `;
    const child = Bun.spawn([process.execPath, '--no-env-file', '-e', code], {
      cwd: root,
      env: {
        ...process.env,
        KORYPHAIOS_DATA_DIR: dataRoot,
        KORYPHAIOS_SKILLS_HOME: childSkills,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode).toBe(0);
    expect(stderrFailures(stderr)).toEqual([]);
    const resources = JSON.parse(stdout.trim());
    expect(resources.installer).toBe(sourceInstaller);
    expect(resources.creator).toBe(sourceCreator);
    expect(resources.missing).toBeNull();
    expect(resources.personal).toBeNull();
    expect(resources.traversal).toBeNull();
    expect(resources.planning).toBe(planning);
    expect(resources.compatibility).toMatchObject({
      status: 'unavailable',
      reason: INCOMPATIBLE_EXTERNAL_SKILL_RESOURCES.get('skill-creator'),
      supportingResources: [join(sourceRoot, 'skill-creator')],
    });
    expect(resources.valid).toBe(false);
  });

  test('preserves but fail-closes Codex-only bundled resources instead of seeding them active', () => {
    for (const [name, unavailableReason] of INCOMPATIBLE_EXTERNAL_SKILL_RESOURCES) {
      const bundled = getBundledSkillContent(name);
      expect(bundled).not.toBeNull();
      const directory = join(personalRoot(), name);
      mkdirSync(directory, { recursive: true });
      const localPath = join(directory, 'SKILL.md');
      const customized = `${bundled!.trim()}\n\n<!-- preserved user note: ${name} -->\n`;
      writeFileSync(localPath, customized);

      seedDefaultSkills();
      expect(readFileSync(localPath, 'utf8')).toBe(customized);
      const revision = listSkills(root).find(
        (skill) => skill.name === name && skill.state === 'active',
      )!;
      expect(revision.validation.valid).toBe(false);
      expect(revision.compatibility).toMatchObject({
        status: 'unavailable',
        reason: unavailableReason,
      });
      // supportingResources uses path.join(), which produces backslashes on
      // Windows. Normalize to forward slashes so the substring check is
      // platform-independent.
      expect(revision.compatibility?.supportingResources[0]?.replaceAll('\\', '/')).toContain(
        `/skills/${name}`,
      );
    }
    const preview = resolveSkills(
      root,
      'Install a Codex skill',
      createTaskContract('Install a Codex skill'),
    );
    expect(preview.selected.map((item) => item.skill.name)).not.toContain('skill-installer');
    expect(preview.rejectedCandidates.map((item) => item.name)).toContain('skill-installer');
    expect(compareBundledSkill('skill-creator')?.changed).toBe(true);
    expect(compareBundledSkill('nonexistent-skill')).toBeNull();
  });

  test('countBundledUpdates tracks edited Kory-native defaults only', () => {
    seedDefaultSkills();
    expect(countBundledUpdates()).toBe(0);

    for (const [index, name] of ['planning', 'research'].entries()) {
      const skillPath = join(personalRoot(), name, 'SKILL.md');
      const content = readFileSync(skillPath, 'utf8');
      writeFileSync(skillPath, `${content.trim()}\n\n<!-- local edit ${name} -->\n`);
      expect(countBundledUpdates()).toBe(index + 1);
    }
  });

  test('applyDefaultUpdate merge-with-agent falls through to keep-local (LLM call is route-only)', () => {
    // The merge-with-agent choice in applyDefaultUpdate should NOT create a
    // placeholder draft — the route handler handles the LLM call separately.
    // So it should behave like keep-local: return the active revision unchanged.
    // First, replace to clear any leftover draft from prior tests
    applyDefaultUpdate(root, 'planning', 'replace');
    const original = listSkills(root).find(
      (skill) => skill.name === 'planning' && skill.state === 'active',
    )!;
    saveSkillDraft(
      root,
      'personal',
      'planning',
      original.content.replace('dependency-ordered', 'locally edited'),
      original.hash,
    );
    activateSkill(root, 'personal', 'planning');
    expect(existsSync(join(personalRoot(), 'planning', 'DRAFT.md'))).toBe(false);
    const result = applyDefaultUpdate(root, 'planning', 'merge-with-agent');
    expect(result.state).toBe('active');
    expect(result.content).toContain('locally edited');
    // No draft should have been created by merge-with-agent
    const drafts = listSkills(root).filter(
      (skill) => skill.name === 'planning' && skill.state === 'draft',
    );
    expect(drafts).toHaveLength(0);
  });
});

describe('skills scan cache', () => {
  test('sees external native document edits and isolates returned revisions', () => {
    const draft = createFreeformSkillDraft(root, {
      source: 'project',
      name: 'cache-probe',
      description: 'Probe the skills scan cache against external edits.',
      instructions: 'Original body for the cache probe.',
    });
    const first = listSkills(root).find((skill) => skill.name === 'cache-probe');
    expect(first).toBeDefined();
    const originalSource = first!.sourceContent;
    const originalDescription = first!.description;

    first!.description = 'mutated-in-memory';
    first!.metadata.activation.push('mutated activation');
    const second = listSkills(root).find((skill) => skill.name === 'cache-probe');
    expect(second!.description).toBe(originalDescription);
    expect(second!.metadata.activation).not.toContain('mutated activation');

    writeFileSync(draft.path, `${draft.sourceContent}\n\nExternal edit marker.`, 'utf8');
    const third = listSkills(root).find((skill) => skill.name === 'cache-probe');
    expect(third!.sourceContent).not.toBe(originalSource);
    expect(third!.sourceContent).toContain('External edit marker.');
  });

  test('detects external edits to a v2 native document with a non-Markdown extension', () => {
    const draft = createSkillDraft(root, {
      source: 'project',
      name: 'cache-probe-text',
      description: 'Use this text skill to probe cache invalidation for native text documents.',
      instructions: 'Inspect the text document and report exact gaps in evidence.',
      sourceContent: 'Inspect the text document and report exact gaps in evidence.',
      coreInstructions: 'Inspect the text document and report exact gaps in evidence.',
      document: { kind: 'text', extension: 'txt', renderer: 'plain', mediaType: 'text/plain' },
      domains: ['verification'],
      activation: ['text cache probe'],
      shouldTrigger: ['run the text cache probe', 'text cache probe for this release'],
      shouldNotTrigger: ['write a poem about weather', 'rename this unrelated variable'],
      evidence: ['Probed text revision'],
      targetMedia: ['any'],
    });
    const first = listSkills(root).find((skill) => skill.name === 'cache-probe-text')!;
    expect(first.path.endsWith('DRAFT.txt')).toBe(true);
    writeFileSync(first.path, `${first.sourceContent}\nExternally edited text body.`, 'utf8');
    const second = listSkills(root).find((skill) => skill.name === 'cache-probe-text')!;
    expect(second.sourceContent).not.toBe(first.sourceContent);
    expect(second.sourceContent).toContain('Externally edited text body.');
  });

  test('fingerprints custom extensions with hyphens and 17-character names', () => {
    for (const extension of ['my-fmt', 'a'.repeat(17)]) {
      const name = `cache-probe-${extension}`;
      const body = `Inspect the ${extension} document and report exact gaps in evidence.`;
      const draft = createSkillDraft(root, {
        source: 'project',
        name,
        description: `Use this ${extension} skill to probe cache invalidation for custom document extensions.`,
        instructions: body,
        sourceContent: body,
        coreInstructions: body,
        document: { kind: 'custom', extension, renderer: 'plain', mediaType: 'text/plain' },
        domains: ['verification'],
        activation: [`${extension} cache probe`],
        shouldTrigger: [`run the ${extension} cache probe`, `${extension} cache probe for release`],
        shouldNotTrigger: ['write a poem about weather', 'rename this unrelated variable'],
        evidence: ['Probed custom extension revision'],
        targetMedia: ['any'],
      });
      const first = listSkills(root).find((skill) => skill.name === name)!;
      expect(first.document.extension).toBe(extension);
      writeFileSync(first.path, `${first.sourceContent} External ${extension} edit.`, 'utf8');
      const second = listSkills(root).find((skill) => skill.name === name)!;
      expect(second.sourceContent).toContain(`External ${extension} edit.`);
    }
  });
});
