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
  test('enforces all three learning modes without limiting human control', () => {
    expect(() => enforceSkillLearningPolicy('human-only', 'human', 'activate')).not.toThrow();
    expect(() => enforceSkillLearningPolicy('human-only', 'agent', 'save-draft')).toThrow();
    expect(() =>
      enforceSkillLearningPolicy('propose-then-verify', 'agent', 'save-draft'),
    ).not.toThrow();
    expect(() => enforceSkillLearningPolicy('propose-then-verify', 'agent', 'activate')).toThrow();
    expect(() => enforceSkillLearningPolicy('automatic', 'agent', 'activate', false)).toThrow();
    expect(() => enforceSkillLearningPolicy('automatic', 'agent', 'activate', true)).not.toThrow();
  });
  test('seeds all 186 V1 packages, including the two host-injected critic controls', () => {
    const packageNames = V1_SKILL_PACKAGE_CATALOG.packages.map((item) => item.sidecar.name).sort();
    expect(packageNames).toHaveLength(186);
    expect(new Set(packageNames).size).toBe(186);

    const active = listSkills(root).filter((skill) => skill.state === 'active');
    expect(active.map((skill) => skill.name).sort()).toEqual(packageNames);
    expect(active.every((skill) => skill.validation.valid)).toBe(true);
    expect(active.every((skill) => skill.metadata.sourceScope === 'local-only')).toBe(true);
    for (const name of INCOMPATIBLE_EXTERNAL_SKILL_RESOURCES.keys()) {
      expect(existsSync(join(personalRoot(), name, 'SKILL.md'))).toBe(false);
    }
  });

  test('builds a lightweight invocation catalog for every invocable library skill', () => {
    const skillContent = (
      name: string,
      invocationMode: 'model-invoked' | 'user-invoked',
      activation: string,
    ) => `---
name: ${name}
description: Exercise ${name} through the invocation catalog. Use when composer skill discovery is audited.
metadata:
  koryphaios:
    version: 1.0.0
    baseVersion: 1.0.0
    baseHash: ${name}-test
    activation: ["${activation}"]
    invocationMode: ${invocationMode}
    contextBudget: 1000
    sourceScope: local-only
---
# ${name}

Apply the ${name} procedure and report concise completion evidence.
`;
    const writeSkill = (
      storeRoot: string,
      name: string,
      content: string,
      file = 'SKILL.md',
      project = false,
    ) => {
      const base = project ? join(storeRoot, '.koryphaios', 'skills', name) : join(storeRoot, name);
      mkdirSync(base, { recursive: true });
      writeFileSync(join(base, file), content);
    };

    writeSkill(
      skillsHome,
      'zz-manual-catalog-skill',
      skillContent('zz-manual-catalog-skill', 'user-invoked', 'manual catalog audit'),
    );
    writeSkill(
      root,
      'zz-project-catalog-skill',
      skillContent('zz-project-catalog-skill', 'model-invoked', 'project catalog audit'),
      'SKILL.md',
      true,
    );
    writeSkill(
      skillsHome,
      'zz-collision-catalog-skill',
      skillContent('zz-collision-catalog-skill', 'model-invoked', 'personal collision audit'),
    );
    writeSkill(
      root,
      'zz-collision-catalog-skill',
      skillContent('zz-collision-catalog-skill', 'model-invoked', 'project collision audit'),
      'SKILL.md',
      true,
    );
    writeSkill(root, 'zz-invalid-catalog-skill', 'not a skill document', 'SKILL.md', true);
    writeSkill(
      root,
      'zz-draft-catalog-skill',
      skillContent('zz-draft-catalog-skill', 'model-invoked', 'draft catalog audit'),
      'DRAFT.md',
      true,
    );

    const catalog = listSkillInvocationCatalog(root);
    const byName = new Map(catalog.map((entry) => [entry.name, entry]));

    const manual = byName.get('zz-manual-catalog-skill');
    expect(manual).toMatchObject({
      source: 'personal',
      invocationMode: 'user-invoked',
      activation: ['manual catalog audit'],
      bundled: false,
      collision: false,
    });
    expect(manual).not.toHaveProperty('content');
    expect(manual).not.toHaveProperty('instructions');
    expect(manual).not.toHaveProperty('hash');

    expect(byName.get('zz-project-catalog-skill')).toMatchObject({
      source: 'project',
      invocationMode: 'model-invoked',
      activation: ['project catalog audit'],
    });
    expect(catalog.filter((entry) => entry.name === 'zz-collision-catalog-skill')).toHaveLength(1);
    expect(byName.get('zz-collision-catalog-skill')).toMatchObject({
      source: 'project',
      collision: true,
    });
    expect(
      listSkillInvocationCatalog(root, { 'zz-collision-catalog-skill': 'personal' }).find(
        (entry) => entry.name === 'zz-collision-catalog-skill',
      ),
    ).toMatchObject({
      source: 'personal',
      collision: true,
    });
    expect(byName.has('zz-invalid-catalog-skill')).toBe(false);
    expect(byName.has('zz-draft-catalog-skill')).toBe(false);
    expect(byName.get('plan-mode')).toMatchObject({
      source: 'personal',
      invocationMode: 'user-invoked',
      bundled: true,
    });
    expect(catalog.findIndex((entry) => entry.name === 'zz-manual-catalog-skill')).toBeLessThan(
      catalog.findIndex((entry) => entry.name === 'zz-project-catalog-skill'),
    );
  });

  test('audits all 186 package definitions, including the critic controls', () => {
    const packageNames = V1_SKILL_PACKAGE_CATALOG.packages.map((item) => item.sidecar.name).sort();
    expect(packageNames).toHaveLength(186);
    const packageNameSet = new Set(packageNames);
    expect(packageNameSet.size).toBe(186);
    const audit = auditBundledSkillDefinitions();
    expect(audit).toEqual({
      valid: true,
      errors: [],
      definitionCount: 186,
      baseCount: 38,
      professionalCount: 48,
      specialistCount: 100,
    });
    const names = BUNDLED_SKILL_DEFINITIONS.map((definition) => definition.name);
    expect(new Set(names).size).toBe(186);
    expect(names.filter((name) => packageNameSet.has(name)).sort()).toEqual(packageNames);
    // The base cohort is 38 definitions, all package-backed now that the
    // critic controls joined the ordinary inventory.
    const baseNames = names.slice(0, audit.baseCount);
    expect(baseNames.filter((name) => packageNameSet.has(name))).toHaveLength(38);
    expect(
      names
        .slice(audit.baseCount, audit.baseCount + audit.professionalCount)
        .filter((name) => packageNameSet.has(name)),
    ).toHaveLength(48);
    expect(
      names
        .slice(audit.baseCount + audit.professionalCount)
        .filter((name) => packageNameSet.has(name)),
    ).toHaveLength(100);

    const activeByName = new Map(listSkills(root).map((skill) => [skill.name, skill]));
    const packageVersions = new Map(
      [...V1_SKILL_PACKAGE_CATALOG.packages, ...V1_SKILL_PACKAGE_CATALOG.runtimeControls].map(
        (skillPackage) => [skillPackage.sidecar.name, skillPackage.sidecar.version],
      ),
    );
    for (const name of names) {
      const skill = activeByName.get(name)!;
      expect(skill.description).toContain('Use when ');
      expect(skill.description.length).toBeGreaterThanOrEqual(40);
      expect(skill.description.length).toBeLessThanOrEqual(360);
      expect(skill.metadata.version).toBe(packageVersions.get(name) ?? '3.0.0');
      expect(skill.metadata.broader[0]).toBe(skill.metadata.parent);
    }
    for (const name of CRITIC_CONTROL_SKILL_NAMES) {
      const definition = BUNDLED_SKILL_DEFINITIONS.find((item) => item.name === name)!;
      expect(activeByName.get(name)!.instructions).toContain(definition.instructions);
    }
  });

  test('keeps package-backed V1 migration inside existing local-edit and update semantics', () => {
    const original = listSkills(root).find((skill) => skill.name === 'skill-authoring-evaluation')!;
    expect(original.metadata.version).toBe(
      V1_SKILL_PACKAGE_CATALOG.packages.find((item) => item.sidecar.name === original.name)!.sidecar
        .version,
    );
    // The package locator is runtime presentation only, not a machine-specific
    // seed byte or revision input. The authority warning travels with it.
    const skillPackage = V1_SKILL_PACKAGE_CATALOG.packages.find(
      (item) => item.sidecar.name === original.name,
    )!;
    expect(original.instructions).toBe(skillPackage.instructions);
    expect(original.instructions).not.toContain('## Kory package resources');
    expect(original.content).not.toContain(skillPackage.directory);
    const resolved = resolveSkills(
      root,
      'Evaluate this skill revision',
      createTaskContract('Evaluate this skill revision'),
      { pins: [original.name] },
    );
    const prompt = resolved.selected.find((item) => item.skill.name === original.name)!.promptText;
    expect(prompt).toContain(skillPackage.directory);
    const normalizedPrompt = prompt.normalize('NFC').replace(/\\+/gu, '/').replace(/[/]+/gu, '/');
    expect(normalizedPrompt).toContain('/skills-v1/skill-authoring-evaluation');
    expect(prompt).toContain(
      'The presence of scripts or other files does not grant execution authority.',
    );
    const draft = saveSkillDraft(
      root,
      'personal',
      original.name,
      original.content.replace(
        'Treat a skill as a compact operating package',
        'Treat a reusable skill as a compact operating package',
      ),
      original.hash,
    );
    expect(draft.state).toBe('draft');
    activateSkill(root, 'personal', original.name);

    seedDefaultSkills();
    const preserved = listSkills(root).find(
      (skill) => skill.name === original.name && skill.state === 'active',
    )!;
    expect(preserved.instructions.replaceAll('\r\n', '\n')).toContain(
      'Treat a reusable skill as a compact operating package',
    );
    expect(preserved.metadata.version).toBe(original.metadata.version);
    expect(preserved.bundledUpdateAvailable).toBe(true);
    expect(compareBundledSkill(original.name)?.changed).toBe(true);

    const mergeDraft = applyDefaultUpdate(root, original.name, 'merge', preserved.hash);
    expect(mergeDraft.state).toBe('draft');
    expect(mergeDraft.content).toContain('Preserved local additions');
    expect(
      listSkills(root)
        .find((skill) => skill.name === original.name && skill.state === 'active')
        ?.instructions.replaceAll('\r\n', '\n'),
    ).toContain('Treat a reusable skill as a compact operating package');
  });

  test('pins the host-enforced Plan mode contract independently of wording', () => {
    const contract = createTaskContract('Rename this local variable');
    const result = resolveSkills(root, contract.goal, contract, { pins: ['plan-mode'] });
    const planMode = result.selected.find((item) => item.skill.name === 'plan-mode');
    expect(planMode?.skill.instructions).toContain('Ask useful questions early and throughout');
    expect(planMode?.skill.instructions).toContain('KORY_PLAN_READY');
  });

  test('does not implicitly activate explicit-only Plan mode from prompt wording', () => {
    const prompt = 'Use plan mode to think through a careful variable rename before editing.';
    const contract = createTaskContract(prompt);
    const automatic = resolveSkills(root, prompt, contract, { contextBudget: 60_000 });
    expect(automatic.selected.map((item) => item.skill.name)).not.toContain('plan-mode');
    expect(automatic.rejectedCandidates).toContainEqual({
      name: 'plan-mode',
      reason: 'Rejected: skill requires explicit user invocation',
    });

    const pinned = resolveSkills(root, prompt, contract, {
      pins: ['plan-mode'],
      contextBudget: 60_000,
    });
    expect(pinned.selected.map((item) => item.skill.name)).toContain('plan-mode');
  });

  test('turns user skill syntax into resolver pins without weakening explicit-only routing', () => {
    expect(
      explicitSkillPinsFromPrompt('$plan-mode /verification rename this variable', [
        'plan-mode',
        'verification',
      ]),
    ).toEqual(['plan-mode', 'verification']);
    expect(explicitSkillPinsFromPrompt('/help explain this', ['help'])).toEqual([]);
    expect(explicitSkillPinsFromPrompt('/home/user/project', ['plan-mode'])).toEqual([]);

    for (const prompt of [
      '/skill plan-mode rename this local variable',
      '$plan-mode rename this local variable',
      '/plan-mode rename this local variable',
    ]) {
      const result = resolveSkills(root, prompt, createTaskContract(prompt), {
        contextBudget: 60_000,
      });
      expect(result.blocked).toBe(false);
      expect(
        result.selected.map((item) => item.skill.name),
        prompt,
      ).toContain('plan-mode');
      expect(result.selected.find((item) => item.skill.name === 'plan-mode')?.reason).toBe(
        'Pinned explicitly for this task',
      );
    }

    const unknown = '/skill definitely-missing-skill rename this variable';
    const unknownResult = resolveSkills(root, unknown, createTaskContract(unknown), {
      contextBudget: 60_000,
    });
    expect(unknownResult.blocked).toBe(true);
    expect(unknownResult.hierarchyErrors).toContain(
      'Pinned skill definitely-missing-skill is unavailable or invalid',
    );

    const ordinary = 'Use plan mode to think through a careful variable rename before editing.';
    expect(
      resolveSkills(root, ordinary, createTaskContract(ordinary), {
        contextBudget: 60_000,
      }).selected.map((item) => item.skill.name),
    ).not.toContain('plan-mode');
  });

  test('uses repository-relative path scopes as a secondary routing signal', () => {
    const prompt = 'Please review the current file and make the smallest correct change.';
    const contract = createTaskContract(prompt);
    const nested = resolveSkills(root, prompt, contract, {
      activePaths: ['infra/main.tf'],
      contextBudget: 60_000,
    });
    const terraform = nested.selected.find((item) => item.skill.name === 'terraform-iac');
    expect(terraform?.reason).toBe('Matched active repository path scope "**/*.tf"');
    expect(nested.evidence.contextPaths).toEqual(['infra/main.tf']);

    const rootLevel = resolveSkills(root, prompt, contract, {
      activePaths: ['main.tf'],
      contextBudget: 60_000,
    });
    expect(rootLevel.selected.map((item) => item.skill.name)).toContain('terraform-iac');

    const unrelated = resolveSkills(root, prompt, contract, {
      activePaths: ['src/main.ts'],
      contextBudget: 60_000,
    });
    expect(unrelated.selected.map((item) => item.skill.name)).not.toContain('terraform-iac');

    const outside = join(root, '..', 'outside.tf');
    const outsideResult = resolveSkills(root, prompt, contract, {
      activePaths: [outside],
      contextBudget: 60_000,
    });
    expect(outsideResult.evidence.contextPaths).toEqual([]);
    expect(outsideResult.selected.map((item) => item.skill.name)).not.toContain('terraform-iac');
  });

  test('the skill feeder honors agent blocks instead of re-stuffing refused skills', () => {
    const prompt = 'Please review the current file and make the smallest correct change.';
    const contract = createTaskContract(prompt);

    // Baseline: terraform-iac is selected through its active path scope.
    const baseline = resolveSkills(root, prompt, contract, {
      activePaths: ['infra/main.tf'],
      contextBudget: 60_000,
    });
    expect(baseline.selected.map((item) => item.skill.name)).toContain('terraform-iac');

    // Blocking a directly matched skill keeps it out entirely.
    const blocked = resolveSkills(root, prompt, contract, {
      activePaths: ['infra/main.tf'],
      agentBlocked: ['terraform-iac'],
      contextBudget: 60_000,
    });
    expect(blocked.selected.map((item) => item.skill.name)).not.toContain('terraform-iac');
    expect(blocked.rejectedCandidates).toContainEqual({
      name: 'terraform-iac',
      reason: 'Rejected: blocked by the agent for this session (manage_skill_feeding)',
    });

    // A blocked pin is ignored with a warning, not a hierarchy error: the
    // agent's refusal wins without failing the turn.
    const blockedPin = resolveSkills(root, prompt, contract, {
      pins: ['plan-mode'],
      agentBlocked: ['plan-mode'],
      contextBudget: 60_000,
    });
    expect(blockedPin.selected.map((item) => item.skill.name)).not.toContain('plan-mode');
    expect(blockedPin.hierarchyErrors).not.toContain(
      'Skill plan-mode cannot be both pinned and removed',
    );
    expect(blockedPin.warnings).toContain(
      'Skill plan-mode is blocked by the agent for this session; its pin was ignored',
    );

    // A blocked skill that a selected skill strictly requires stays as a
    // minimal dependency stub so the manifest remains hierarchy closed.
    const stubbed = resolveSkills(root, prompt, contract, {
      activePaths: ['infra/main.tf'],
      agentBlocked: ['architecture-planning'],
      contextBudget: 60_000,
    });
    const stub = stubbed.selected.find((item) => item.skill.name === 'architecture-planning');
    expect(stub?.representation).toBe('minimal');
    expect(stub?.directSelection).toBe(false);
    expect(stubbed.warnings.join(' ')).toContain('minimal hierarchy dependency stubs');
    expectLosslessOrderedSkillContext(stubbed);
  });

  test('the feeder downgrades skills whose full text the agent already holds', () => {
    const prompt = 'Please review the current file and make the smallest correct change.';
    const contract = createTaskContract(prompt);

    // Without the marker a directly selected skill upgrades past minimal.
    const full = resolveSkills(root, prompt, contract, {
      pins: ['plan-mode'],
      contextBudget: 60_000,
    });
    const fullPlan = full.selected.find((item) => item.skill.name === 'plan-mode');
    expect(fullPlan?.representation).not.toBe('minimal');

    // With the marker the same selection stays a short reminder: the full
    // text already lives in the agent's context from load_skill_detail.
    const pointer = resolveSkills(root, prompt, contract, {
      pins: ['plan-mode'],
      detailAlreadyInContext: ['plan-mode'],
      contextBudget: 60_000,
    });
    const pointerPlan = pointer.selected.find((item) => item.skill.name === 'plan-mode');
    expect(pointerPlan?.representation).toBe('reminder');
    expect(pointerPlan?.promptText.length).toBeLessThan(600);
    expect(pointerPlan?.promptText).toContain('already in your context in full');
    expect(pointer.warnings.join(' ')).toContain(
      "full guidance is already in this agent's context from load_skill_detail",
    );
    expectLosslessOrderedSkillContext(pointer);
  });

  test('loads V1 package cores without appending retired playbooks to migrated skills', () => {
    const skills = listSkills(root);
    const experience = skills.find((skill) => skill.name === 'human-experience')!;
    const visualDesign = skills.find((skill) => skill.name === 'visual-interface-design')!;
    const visualVerification = skills.find((skill) => skill.name === 'visual-verification')!;
    const routing = skills.find((skill) => skill.name === 'task-routing')!;
    expect(experience.instructions).toContain('Own the end-to-end human outcome');
    expect(experience.instructions).toContain('[Sources](references/sources.md)');
    expect(experience.instructions).not.toContain('Map entry, orientation, setup');
    expect(visualDesign.instructions).toContain('State the visual direction.');
    expect(visualDesign.instructions).toContain('Build a matrix from the actual supplied surfaces');
    expect(visualDesign.instructions).toContain(
      'This skill owns visual direction and rendered state critique',
    );
    expect(visualVerification.instructions).toContain(
      'Mark each product visual claim passed, failed, or unavailable/inconclusive and attach the capture plus environment that supports it.',
    );
    expect(visualVerification.instructions).toContain(
      "Keep the audit's completeness and accuracy separate from the product's condition:",
    );
    expect(visualVerification.instructions).toContain('do not force browser responsiveness');
    expect(routing.instructions).not.toContain('Map entry, orientation, setup');
  });

  test('keeps medium anti-slop guidance specific without weakening web checks', () => {
    const skills = listSkills(root);
    const web = skills.find((skill) => skill.name === 'web-interface')!;
    const native = skills.find((skill) => skill.name === 'native-interface')!;
    const terminal = skills.find((skill) => skill.name === 'terminal-interface')!;
    const embedded = skills.find((skill) => skill.name === 'embedded-interface')!;
    expect(web.instructions).toContain('For web visual anti-slop');
    expect(native.instructions).toContain('For native visual anti-slop');
    expect(terminal.instructions).toContain('For terminal anti-slop');
    expect(embedded.instructions).toContain('For embedded anti-slop');
  });

  test('preserves historical playbooks without requiring one for a new V1 package', () => {
    expect(PROFESSIONAL_SKILL_DEFINITIONS).toHaveLength(48);
    const packagesWithoutPlaybooks = [
      'plan-mode',
      'dash-free-writing',
      'response-style',
      'rich-communication',
      'design-taste',
      'critic-auto-selection',
      'critic-review',
    ];
    // These package-backed skills use standalone guidance and have no
    // historical playbooks. Compare exact names.
    const historicalNames = V1_SKILL_PACKAGE_CATALOG.packages
      .map((item) => item.sidecar.name)
      .filter((name) => !packagesWithoutPlaybooks.includes(name))
      .sort();
    expect(historicalNames).toHaveLength(179);
    expect(Object.keys(SKILL_PLAYBOOKS).sort()).toEqual(historicalNames);
    for (const name of historicalNames) {
      expect(SKILL_PLAYBOOKS[name]?.split(/\s+/).length).toBeGreaterThan(100);
    }
    for (const name of packagesWithoutPlaybooks) {
      expect(SKILL_PLAYBOOKS[name]).toBeUndefined();
    }
    expect(PLAN_MODE_SKILL_INSTRUCTIONS.split(/\s+/).length).toBeGreaterThan(100);
    const writing = BUNDLED_SKILL_DEFINITIONS.find(
      (definition) => definition.name === 'dash-free-writing',
    )!;
    expect(writing.instructions).toContain('Preserve exact material');
    expect(SKILL_PLAYBOOKS[writing.name]).toBeUndefined();
  });

  test('keeps low-reasoning cross-medium trials out of web and stack defaults', () => {
    const scenarios = [
      {
        goal: 'Design the interaction and UX direction for a desktop-native visual editor for a new custom language. It must support keyboard-first use, screen-reader compatibility, large projects, errors, interruption, and recovery. Do not assume web technologies.',
        kind: 'ui' as const,
        medium: 'native',
        expected: ['human-experience', 'interaction-design', 'accessibility-practice'],
        forbidden: ['web-interface'],
      },
      {
        goal: 'Build a backend for an unfamiliar custom language toolchain; choose topology only after examining deployment, trust, latency, state, offline operation, and user/operator needs. The task gives no language, database, or network assumption.',
        kind: 'feature' as const,
        medium: 'any',
        expected: ['backend-engineering', 'compiler-runtime-backend'],
        forbidden: ['web-interface'],
      },
      {
        goal: 'Plan a privacy and authorization review for a local-first desktop device-control system that occasionally synchronizes. We do not yet know its network, operating system, identity, or storage design.',
        kind: 'security-infra' as const,
        medium: 'native',
        expected: ['application-security', 'authorization-security', 'privacy-engineering'],
        forbidden: ['embedded-device-security'],
      },
    ];
    for (const scenario of scenarios) {
      const result = resolveSkills(
        root,
        scenario.goal,
        createTaskContract(scenario.goal, { taskKind: scenario.kind }),
        { targetMedium: scenario.medium },
      );
      const selected = result.selected.map((item) => item.skill.name);
      for (const name of scenario.expected) expect(selected).toContain(name);
      for (const name of scenario.forbidden) expect(selected).not.toContain(name);
    }
  });

  test('reports and ignores metadata that attempts to grant authority', () => {
    // This is a pure validation test. The actual bundled template is the same
    // source used by the seeder; no full personal library is needed here.
    expect(readdirSync(skillsHome)).toEqual([]);
    const original = getBundledSkillContent('implementation');
    expect(original).not.toBeNull();
    expect(original).toContain('\nmetadata:\n');
    const originalValidation = validateSkillContent(original!);
    expect(originalValidation.valid).toBe(true);
    expect(originalValidation.ignoredAuthorityClaims).toEqual([]);
    const content = original!.replace(
      'metadata:',
      'allowed-tools: [bash]\nnetwork: true\nmetadata:',
    );
    expect(content).not.toBe(original);
    const result = validateSkillContent(content);
    expect(result.valid).toBe(true);
    expect(result.ignoredAuthorityClaims).toEqual(['allowed-tools', 'network']);
    expect(readdirSync(skillsHome)).toEqual([]);
  });

  test('keeps direct edits draft-only until validation and trigger tests pass', () => {
    const original = listSkills(root).find((skill) => skill.name === 'implementation')!;
    const draft = saveSkillDraft(
      root,
      'personal',
      'implementation',
      original.content.replace('smallest coherent', 'smallest sufficient'),
      original.hash,
    );
    expect(draft.state).toBe('draft');
    expect(
      listSkills(root).find((skill) => skill.name === 'implementation' && skill.state === 'active')
        ?.hash,
    ).toBe(original.hash);
    expect(testSkill(draft).passed).toBe(true);
    const activated = activateSkill(root, 'personal', 'implementation');
    expect(activated.content).toContain('smallest sufficient');
    const directory = join(personalRoot(), 'implementation');
    expect(existsSync(join(directory, 'DRAFT.md'))).toBe(false);
    const retiredDraft = readdirSync(directory).find((name) => name.startsWith('DRAFT.activated-'));
    expect(retiredDraft).toBeDefined();
    expect(readFileSync(join(directory, retiredDraft!), 'utf8')).toBe(draft.content);
  });

  test('creates a portable native-editor draft instead of calling a missing route', () => {
    const draft = createSkillDraft(root, {
      source: 'project',
      name: 'release-evidence-review',
      description:
        'Review release evidence and recovery claims. Use when a release candidate needs an independent readiness check.',
      instructions:
        'Inspect the claimed gates, reproduce the highest-risk checks, record unavailable evidence, and reject unsupported readiness claims.',
      domains: ['release', 'verification'],
      activation: ['release evidence', 'readiness review'],
      shouldTrigger: ['review this release evidence', 'check release readiness claims'],
      shouldNotTrigger: ['write a marketing headline', 'rename this local variable'],
      evidence: ['Reproduced gates', 'Explicit unavailable checks'],
      broader: ['verification'],
      facets: ['security-review'],
      requires: ['testing-engineering'],
      conflicts: ['documents-communication'],
      excludes: ['marketing only'],
      targetMedia: ['wearable display'],
      depth: 1,
      contextBudget: 2600,
    });
    expect(draft.state).toBe('draft');
    expect(draft.description.startsWith('Review release evidence')).toBe(true);
    expect(draft.metadata.broader).toEqual(['verification']);
    expect(draft.metadata.facets).toEqual(['security-review']);
    expect(draft.metadata.requires).toEqual(['testing-engineering']);
    expect(draft.metadata.conflicts).toEqual(['documents-communication']);
    expect(draft.metadata.excludes).toEqual(['marketing only']);
    expect(draft.metadata.targetMedia).toEqual(['wearable display']);
    expect(draft.metadata.depth).toBe(1);
    expect(draft.metadata.contextBudget).toBe(2600);
    expect(draft.validation.valid).toBe(true);
    expect(testSkill(draft).passed).toBe(true);
    expect(() =>
      createSkillDraft(root, {
        source: 'project',
        name: 'release-evidence-review',
        description:
          'Attempt to replace an existing draft. Use when collision behavior itself is under test.',
        instructions:
          'This content must never replace the already-created same-scope draft or any of its user data.',
        domains: ['verification'],
        activation: ['replace existing draft'],
        shouldTrigger: ['replace this existing draft', 'test same scope creation'],
        shouldNotTrigger: ['write a slogan', 'rename a variable'],
        evidence: ['Original draft remains byte-identical'],
      }),
    ).toThrow('already exists in project scope');
    expect(readFileSync(join(root, '.koryphaios', 'skills', draft.name, 'DRAFT.md'), 'utf8')).toBe(
      draft.content,
    );
  });

  test('creates a freeform draft without requiring the routing template', () => {
    const draft = createFreeformSkillDraft(root, {
      source: 'project',
      name: 'my-own-workflow',
      description: 'Follow my custom workflow exactly as written.',
      instructions: 'Do the first thing, make the user-defined decision, then verify the result.',
    });

    expect(draft.state).toBe('draft');
    expect(draft.instructions).toContain('make the user-defined decision');
    expect(draft.metadata.activation).toEqual([]);
    expect(draft.metadata.shouldTrigger).toEqual([]);
    expect(draft.metadata.targetMedia).toEqual(['any']);
    expect(draft.validation.valid).toBe(true);
    expect(testSkill(draft).passed).toBe(false);
  });

  test('publishes same-scope drafts with a process-safe no-replace CAS and bounded stale cleanup', async () => {
    seedDefaultSkills();
    const skillsModuleUrl = new URL('../skills.ts', import.meta.url).href;
    const description =
      'Audit concurrent same-scope creation. Use when process-safe no-overwrite behavior requires independent verification.';
    const baseInput = {
      source: 'project',
      description,
      domains: ['verification'],
      activation: ['concurrent creation audit'],
      shouldTrigger: ['audit concurrent skill creation', 'verify same scope race safety'],
      shouldNotTrigger: ['write a slogan', 'rename a variable'],
      evidence: ['One winner and one conflict'],
    };

    const staleName = 'stale-publication-recovery';
    const staleDirectory = join(root, '.koryphaios', 'skills', staleName);
    mkdirSync(staleDirectory, { recursive: true });
    const staleTemporary = join(staleDirectory, 'DRAFT.create-crashed-process.tmp');
    writeFileSync(staleTemporary, 'fully unpublished stale bytes');
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(staleTemporary, old, old);
    createSkillDraft(root, {
      ...baseInput,
      name: staleName,
      instructions:
        'Publish a new verified draft and remove only the bounded stale temporary file left by an interrupted prior publication.',
    });
    expect(existsSync(staleTemporary)).toBe(false);

    for (let index = 0; index < 6; index += 1) {
      const name = `same-scope-process-race-${index}`;
      const barrier = join(root, `skill-create-barrier-${index}`);
      const code = `
        import { existsSync } from 'node:fs';
        import { createSkillDraft } from ${JSON.stringify(skillsModuleUrl)};
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(process.env.KORY_SKILL_CREATE_BARRIER)) Atomics.wait(sleeper, 0, 0, 2);
        const marker = process.env.KORY_SKILL_CREATE_MARKER;
        try {
          createSkillDraft(process.env.KORY_SKILL_CREATE_PROJECT, {
            ${Object.entries(baseInput)
              .map(([key, value]) => `${key}: ${JSON.stringify(value)},`)
              .join('\n')}
            name: ${JSON.stringify(name)},
            instructions: 'Preserve the first concurrent writer and reject the other without replacement. Durable writer marker: ' + marker,
          });
          console.log('OK:' + marker);
        } catch (error) {
          console.log((error?.name === 'SkillDraftConflictError' ? 'CONFLICT:' : 'ERROR:') + marker + ':' + String(error));
        }
      `;
      const spawnWriter = (marker: 'A' | 'B') =>
        Bun.spawn([process.execPath, '-e', code], {
          cwd: process.cwd(),
          env: {
            ...process.env,
            KORYPHAIOS_SKILLS_HOME: skillsHome,
            KORY_SKILL_CREATE_PROJECT: root,
            KORY_SKILL_CREATE_BARRIER: barrier,
            KORY_SKILL_CREATE_MARKER: marker,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        });
      const writers = [spawnWriter('A'), spawnWriter('B')];
      writeFileSync(barrier, 'go');
      const outputs = await Promise.all(
        writers.map(async (writer) => {
          const [exitCode, stdout, stderr] = await Promise.all([
            writer.exited,
            new Response(writer.stdout).text(),
            new Response(writer.stderr).text(),
          ]);
          expect(exitCode).toBe(0);
          expect(stderrFailures(stderr)).toEqual([]);
          return stdout.trim();
        }),
      );
      expect(outputs.filter((output) => output.startsWith('OK:'))).toHaveLength(1);
      expect(outputs.filter((output) => output.startsWith('CONFLICT:'))).toHaveLength(1);
      const winner = outputs.find((output) => output.startsWith('OK:'))!.slice(3);
      const persisted = readFileSync(join(root, '.koryphaios', 'skills', name, 'DRAFT.md'), 'utf8');
      expect(persisted).toContain(`Durable writer marker: ${winner}`);
      expect(
        readdirSync(join(root, '.koryphaios', 'skills', name)).filter((entry) =>
          entry.startsWith('DRAFT.create-'),
        ),
      ).toEqual([]);
    }
  });

  test('rejects a draft whose frontmatter name diverges from its stable directory id', () => {
    const implementation = listSkills(root).find((skill) => skill.name === 'implementation')!;
    saveSkillDraft(
      root,
      'personal',
      'implementation',
      implementation.content.replace('name: implementation', 'name: forged-implementation'),
      implementation.hash,
    );
    expect(() => activateSkill(root, 'personal', 'implementation')).toThrow(
      'Skill frontmatter name must match its directory name',
    );
  });

  test('rejects unsafe structured relations before writing a draft', () => {
    const base = {
      source: 'project' as const,
      name: 'bounded-review',
      description:
        'Review bounded evidence and recovery behavior. Use when a local change needs focused independent verification.',
      instructions:
        'Inspect the claimed behavior, reproduce the relevant boundary, record exact evidence, and reject unsupported completion claims.',
      domains: ['verification'],
      activation: ['bounded review'],
      shouldTrigger: ['review this bounded change', 'verify this recovery behavior'],
      shouldNotTrigger: ['write a product slogan', 'rename a local variable'],
      evidence: ['Reproduced behavior'],
      targetMedia: ['any'],
      depth: 0,
      contextBudget: 2000,
    };
    expect(() => createSkillDraft(root, { ...base, broader: ['../verification'] })).toThrow(
      'Invalid broader skill ID',
    );
    expect(() => createSkillDraft(root, { ...base, broader: ['missing-skill'], depth: 1 })).toThrow(
      'Unknown related skill ID',
    );
    expect(() =>
      createSkillDraft(root, {
        ...base,
        name: 'verification',
        source: 'project',
        broader: ['functional-verification'],
        depth: 2,
      }),
    ).toThrow('Hierarchy cycle detected');
    expect(() =>
      createSkillDraft(root, {
        ...base,
        name: 'testing-engineering',
        source: 'project',
        requires: ['property-fuzz-differential-testing'],
      }),
    ).toThrow('Skill dependency cycle detected');
    expect(existsSync(join(root, '.koryphaios', 'skills', base.name, 'DRAFT.md'))).toBe(false);
  });

  test('selects small relevant bundles and blocks unresolved personal/project collisions', () => {
    // A fitting bug bundle respects the planning allowance. The native-medium
    // mandatory closure is larger and is covered by the overflow regression below.
    const contract = createTaskContract('Fix the settings crash');
    const result = resolveSkills(root, contract.goal, contract);
    expect(result.blocked).toBe(false);
    expect(result.selected.map((item) => item.skill.name)).toContain('debugging');
    expect(result.contextBudget).toBe(30_000);
    expect(result.totalContextCost).toBeLessThanOrEqual(30_000);
    expect(result.warnings).toEqual([]);

    const personal = listSkills(root).find((skill) => skill.name === 'debugging')!;
    const directory = join(root, '.koryphaios', 'skills', 'debugging');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, 'SKILL.md'),
      personal.content.replace('version: 3.0.0', 'version: 3.0.1'),
    );
    const collision = resolveSkills(root, contract.goal, contract);
    expect(collision.blocked).toBe(true);
    expect(collision.collisions[0]?.name).toBe('debugging');
    expect(
      resolveSkills(root, contract.goal, contract, { collisionChoices: { debugging: 'project' } })
        .blocked,
    ).toBe(false);
  });

  test('preserves mandatory native guidance and omits optional bundles on context-budget overflow', () => {
    const contract = createTaskContract('Fix the native settings crash');
    // ADR-008 requires complete direct/core guidance and its broader/requires
    // closure even when minimal exceeds the allowance. 30k is not a hard cap
    // that permits truncating authored V1 bodies or dropping a live ancestor.
    const mandatoryNames = [
      'task-routing',
      'debugging',
      'testing-engineering',
      'verification',
      'native-interface',
      'frontend-engineering',
      'visual-interface-design',
      'human-experience',
    ].sort();
    for (const contextBudget of [undefined, 30_000]) {
      const result = resolveSkills(root, contract.goal, contract, {
        targetMedium: 'native',
        contextBudget,
      });
      expect(result.blocked).toBe(false);
      expect(result.hierarchyErrors).toEqual([]);
      expect(result.contextBudget).toBe(30_000);
      expect(result.totalContextCost).toBeGreaterThan(result.contextBudget);
      expect(result.selected.map((item) => item.skill.name).sort()).toEqual(mandatoryNames);
      expect(result.omittedByBudget).toEqual(
        expect.arrayContaining([
          'accessibility-practice',
          'interaction-design',
          'repository-environment-discovery',
        ]),
      );
      expect(result.warnings.join(' ')).toContain(
        `Mandatory skill guidance requires ${result.totalContextCost} characters but the context budget is ${result.contextBudget}`,
      );
      expect(result.totalContextCost).toBe(result.promptText.length);
      expect(result.totalContextCost).toBe(
        result.contextOverheadCost +
          result.selected.reduce((sum, item) => sum + item.contextCost, 0),
      );
      const selectedNames = result.selected.map((item) => item.skill.name);
      for (const item of result.selected) {
        expect(item.representation).toBe('minimal');
        expect(item.contextCost).toBe(item.promptText.length);
        const authored = V1_SKILL_PACKAGE_CATALOG.packages.find(
          (skillPackage) => skillPackage.sidecar.name === item.skill.name,
        )!;
        expect(item.promptText).toContain(
          authored.instructions.replace(/^(?:#\s+[^\n]+\n+)+/, '').trim(),
        );
        for (const dependency of [
          ...item.skill.metadata.broader,
          ...item.skill.metadata.requires,
        ]) {
          expect(selectedNames).toContain(dependency);
          expect(selectedNames.indexOf(dependency)).toBeLessThan(
            selectedNames.indexOf(item.skill.name),
          );
        }
      }
    }
  });
});
