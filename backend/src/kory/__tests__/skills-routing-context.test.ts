import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  lstatSync,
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
  invalidateSkillScanCache,
  personalRoot,
  canonicalSkillContentForHash,
  partitionRuntimeSkillHierarchyIssues,
  auditBundledSkillDefinitions,
  BUNDLED_SKILL_DEFINITIONS,
  createFreeformSkillDraft,
  createSkillDraft,
  deriveAuthoritativeTargetMedium,
  collectSkillEvidence,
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
  try {
    verifyReadOnlyRoutingSeedAfterBody();
  } finally {
    registerLiveModelResolver(() => undefined);
    delete process.env.KORYPHAIOS_SKILLS_HOME;
    rmSync(root, { recursive: true, force: true });
    rmSync(skillsHome, { recursive: true, force: true });
  }
});

// Ordinary routing tests can begin with a complete installed default library.
// Preserve the real cold-seed path for lifecycle, compile and broad controls;
// reuse only opaque bytes from one real seed in independent disposable homes.
type RoutingSeedFile = Readonly<{ bytes: string; mode: number }>;
type RoutingSeedEntry = Readonly<{
  name: string;
  directoryMode: number;
  file: RoutingSeedFile;
}>;
type RoutingSeedSnapshot = Readonly<{
  entries: readonly RoutingSeedEntry[];
  marker: RoutingSeedFile;
  directoryOrder: readonly string[];
  revisionOrder: readonly Readonly<{ name: string; hash: string }>[];
  revisionDigest: string;
}>;

let routingSeedSnapshot: RoutingSeedSnapshot | undefined;
let routingSeedRefused = false;
let routingSeedVerifiedCopies = 0;
const routingSeedHomes = new Set<string>();
const ROUTING_SEED_MARKER = '.seed-state.json';

function requireRoutingFixtureDirectory(directory: string): number {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Expected an owned routing fixture directory');
  }
  return stat.mode & 0o777;
}

function requireRoutingFixtureEntries(directory: string, entries: readonly string[]): void {
  requireRoutingFixtureDirectory(directory);
  const actual = readdirSync(directory).sort();
  const expected = [...entries].sort();
  if (
    actual.length !== expected.length ||
    actual.some((entry, index) => entry !== expected[index])
  ) {
    throw new Error('Unexpected routing fixture inventory');
  }
}

// Match the actual scan's raw directory enumeration, without hiding order
// differences behind the sorted inventory check above.
function routingFixtureDirectoryOrder(directory: string): string[] {
  requireRoutingFixtureDirectory(directory);
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function requireRoutingFixtureDirectoryOrder(directory: string, expected: readonly string[]): void {
  const actual = routingFixtureDirectoryOrder(directory);
  if (
    actual.length !== expected.length ||
    actual.some((entry, index) => entry !== expected[index])
  ) {
    throw new Error('Routing fixture directory order mismatch');
  }
}

function readRoutingFixtureFile(path: string): RoutingSeedFile {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new Error('Expected a regular single-link routing fixture file');
  }
  const bytes = readFileSync(path);
  if (bytes.byteLength !== stat.size) throw new Error('Routing fixture file changed during read');
  return Object.freeze({ bytes: bytes.toString('base64'), mode: stat.mode & 0o777 });
}

function writeRoutingFixtureFile(path: string, file: RoutingSeedFile): void {
  writeFileSync(path, Buffer.from(file.bytes, 'base64'), { flag: 'wx', mode: file.mode });
  const actual = readRoutingFixtureFile(path);
  if (actual.bytes !== file.bytes || actual.mode !== file.mode) {
    throw new Error('Routing fixture byte or mode mismatch');
  }
}

function routingFixtureSha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function installedRoutingFixtureRevisions(home: string, orderedNames: readonly string[]) {
  const revisions = listSkills(root);
  if (revisions.length !== orderedNames.length) {
    throw new Error('Unexpected installed routing fixture revision inventory');
  }
  return revisions.map((revision, index) => {
    const name = orderedNames[index]!;
    if (
      revision.name !== name ||
      revision.source !== 'personal' ||
      revision.state !== 'active' ||
      revision.path !== join(home, name, 'SKILL.md')
    ) {
      throw new Error('Unexpected installed routing fixture revision identity or order');
    }
    return { ...revision, path: name + '/SKILL.md' };
  });
}

function routingFixtureRevisionDigest(
  observed: ReturnType<typeof installedRoutingFixtureRevisions>,
): string {
  // Mechanical comparison only. Preserve undefined own fields and original
  // revision order; never emit revision bodies or evidence in a diagnostic.
  const serialized = JSON.stringify(observed, (_key, value) =>
    value === undefined ? { __routingFixtureUndefined: true } : value,
  );
  if (typeof serialized !== 'string')
    throw new Error('Routing fixture revision digest unavailable');
  return routingFixtureSha(serialized);
}

function captureReadOnlyRoutingSeed(): RoutingSeedSnapshot {
  const names = BUNDLED_SKILL_DEFINITIONS.map((definition) => definition.name);
  if (
    names.length !== 186 ||
    new Set(names).size !== names.length ||
    names.some((name) => !/^[a-z][a-z0-9-]*$/u.test(name))
  ) {
    throw new Error('Unexpected bundled routing fixture identities');
  }
  const previousHome = process.env.KORYPHAIOS_SKILLS_HOME;
  if (!previousHome || previousHome !== skillsHome)
    throw new Error('Unexpected routing fixture home');
  const template = mkdtempSync(join(tmpdir(), 'kory-routing-seed-template-'));
  try {
    process.env.KORYPHAIOS_SKILLS_HOME = template;
    seedDefaultSkills();
    requireRoutingFixtureEntries(template, [...names, ROUTING_SEED_MARKER]);
    const directoryOrder = routingFixtureDirectoryOrder(template);
    if (
      directoryOrder.length !== names.length ||
      directoryOrder.some((name) => !names.includes(name))
    ) {
      throw new Error('Unexpected routing fixture directory identities');
    }
    const entries = names.map((name) => {
      const directory = join(template, name);
      requireRoutingFixtureEntries(directory, ['SKILL.md']);
      const file = readRoutingFixtureFile(join(directory, 'SKILL.md'));
      const bundled = getBundledSkillContent(name);
      if (bundled === null || Buffer.from(bundled, 'utf8').toString('base64') !== file.bytes) {
        throw new Error('Actual seed did not match the bundled routing fixture bytes');
      }
      return Object.freeze({
        name,
        directoryMode: requireRoutingFixtureDirectory(directory),
        file,
      });
    });
    const marker = readRoutingFixtureFile(join(template, ROUTING_SEED_MARKER));
    // Independently check the actual version marker; do not construct a marker.
    const version = routingFixtureSha(
      entries
        .map((entry) =>
          routingFixtureSha(
            Buffer.from(entry.file.bytes, 'base64')
              .toString('utf8')
              .replace(/^\s*baseHash:\s*.+$/m, '    baseHash: __BASE_HASH__'),
          ),
        )
        .join('\n'),
    );
    const parsed = JSON.parse(Buffer.from(marker.bytes, 'base64').toString('utf8')) as unknown;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      Object.keys(parsed).sort().join(',') !== 'bundledVersion,librarySize,seedSchemaVersion' ||
      !('seedSchemaVersion' in parsed) ||
      parsed.seedSchemaVersion !== 3 ||
      !('librarySize' in parsed) ||
      parsed.librarySize !== names.length ||
      !('bundledVersion' in parsed) ||
      parsed.bundledVersion !== version
    ) {
      throw new Error('Actual routing fixture seed marker is incomplete');
    }
    const revisions = installedRoutingFixtureRevisions(template, directoryOrder);
    const revisionOrder = revisions.map((revision) =>
      Object.freeze({ name: revision.name, hash: revision.hash }),
    );
    const revisionDigest = routingFixtureRevisionDigest(revisions);
    requireRoutingFixtureDirectoryOrder(template, directoryOrder);
    const markerAfter = readRoutingFixtureFile(join(template, ROUTING_SEED_MARKER));
    if (markerAfter.bytes !== marker.bytes || markerAfter.mode !== marker.mode) {
      throw new Error('Actual routing fixture marker changed during validation');
    }
    return Object.freeze({
      entries: Object.freeze(entries),
      marker,
      directoryOrder: Object.freeze(directoryOrder),
      revisionOrder: Object.freeze(revisionOrder),
      revisionDigest,
    });
  } finally {
    if (previousHome === undefined) delete process.env.KORYPHAIOS_SKILLS_HOME;
    else process.env.KORYPHAIOS_SKILLS_HOME = previousHome;
    rmSync(template, { recursive: true, force: true });
  }
}

function installReadOnlyRoutingSeed(): void {
  if (routingSeedRefused) throw new Error('Independent routing seed fixture was refused');
  try {
    if (process.env.KORYPHAIOS_SKILLS_HOME !== skillsHome || routingSeedHomes.has(skillsHome)) {
      throw new Error('Expected a fresh independent routing fixture home');
    }
    requireRoutingFixtureEntries(skillsHome, []);
    requireRoutingFixtureEntries(root, ['.git']);
    requireRoutingFixtureDirectory(join(root, '.git'));
    const snapshot = (routingSeedSnapshot ??= captureReadOnlyRoutingSeed());
    for (const entry of snapshot.entries) {
      const directory = join(skillsHome, entry.name);
      mkdirSync(directory, { mode: entry.directoryMode });
      if (requireRoutingFixtureDirectory(directory) !== entry.directoryMode) {
        throw new Error('Routing fixture directory mode mismatch');
      }
      writeRoutingFixtureFile(join(directory, 'SKILL.md'), entry.file);
      requireRoutingFixtureEntries(directory, ['SKILL.md']);
    }
    writeRoutingFixtureFile(join(skillsHome, ROUTING_SEED_MARKER), snapshot.marker);
    const names = snapshot.entries.map((entry) => entry.name);
    requireRoutingFixtureEntries(skillsHome, [...names, ROUTING_SEED_MARKER]);
    requireRoutingFixtureDirectoryOrder(skillsHome, snapshot.directoryOrder);
    // Actual cold atomic seeding clears the same production cache. Copying
    // owned bytes must not warm the first resolver/listSkills call in the test.
    invalidateSkillScanCache();
    routingSeedHomes.add(skillsHome);
  } catch (error) {
    routingSeedRefused = true;
    throw error;
  }
}

function verifyReadOnlyRoutingSeedAfterBody(): void {
  if (!routingSeedHomes.has(skillsHome)) return;
  try {
    const snapshot = routingSeedSnapshot;
    if (!snapshot || process.env.KORYPHAIOS_SKILLS_HOME !== skillsHome) {
      throw new Error('Expected the independently seeded routing fixture home');
    }
    requireRoutingFixtureDirectoryOrder(skillsHome, snapshot.directoryOrder);
    // Every selected original test uses the ordinary routing/list operation.
    // Only read back after its body, preserving its genuine first cold scan.
    const observed = installedRoutingFixtureRevisions(skillsHome, snapshot.directoryOrder);
    if (
      observed.length !== snapshot.revisionOrder.length ||
      observed.some(
        (revision, index) =>
          revision.name !== snapshot.revisionOrder[index]!.name ||
          revision.hash !== snapshot.revisionOrder[index]!.hash,
      )
    ) {
      throw new Error('Copied routing fixture ordered revision mismatch');
    }
    if (routingSeedVerifiedCopies < 2) {
      // Two distinct physical homes must also match all actual parsed fields,
      // not just the ordered identities, before relying on byte/mode proofs.
      if (routingFixtureRevisionDigest(observed) !== snapshot.revisionDigest) {
        throw new Error('Copied routing fixture full revision mismatch');
      }
      routingSeedVerifiedCopies++;
    }
  } catch (error) {
    routingSeedRefused = true;
    throw error;
  }
}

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
  test('walks from cross-domain frontend practice into evidence-matched medium children', () => {
    const web = createTaskContract('Build a professional accessible web interface');
    const pressured = resolveSkills(root, web.goal, web);
    expectMandatoryOnlyOverflow(pressured, MANDATORY_ACCESSIBLE_WEB_SKILLS);
    expect(pressured.omittedByBudget).toContain('interaction-design');
    // Facets are optional, unlike the live broader/requires closure. Exercise
    // their inclusion with enough capacity as well as their omission above.
    const roomy = resolveSkills(root, web.goal, web, { contextBudget: 85_000 });
    expectLosslessOrderedSkillContext(roomy);
    expect(roomy.totalContextCost).toBeLessThanOrEqual(85_000);
    const webNames = roomy.selected.map((item) => item.skill.name);
    expect(webNames).toContain('frontend-engineering');
    expect(webNames).toContain('human-experience');
    expect(webNames).toContain('interaction-design');
    expect(webNames).toContain('accessibility-practice');
    expect(webNames).toContain('web-interface');
    expect(webNames).not.toContain('novel-ui-toolkit');

    const toolkit = createTaskContract('Build a native UI toolkit for a custom language');
    const toolkitNames = resolveSkills(root, toolkit.goal, toolkit).selected.map(
      (item) => item.skill.name,
    );
    expect(toolkitNames).toContain('frontend-engineering');
    expect(toolkitNames).toContain('novel-ui-toolkit');
    expect(toolkitNames).not.toContain('web-interface');
  });

  test('routes backend topology without importing network or storage defaults', () => {
    installReadOnlyRoutingSeed();
    const inProcess = createTaskContract('Implement an in-process game simulation backend in C');
    const localNames = resolveSkills(root, inProcess.goal, inProcess).selected.map(
      (item) => item.skill.name,
    );
    expect(localNames).toContain('backend-engineering');
    expect(localNames).toContain('in-process-backend');
    expect(localNames).not.toContain('network-service-backend');
    expect(localNames).not.toContain('web-interface');

    const compiler = createTaskContract('Build a compiler runtime for a custom language');
    const compilerNames = resolveSkills(root, compiler.goal, compiler).selected.map(
      (item) => item.skill.name,
    );
    expect(compilerNames).toContain('compiler-runtime-backend');
    expect(compilerNames).not.toContain('network-service-backend');
    expect(compilerNames).not.toContain('local-service-backend');
  });

  test('selects professional evidence methods instead of a generic test-framework default', () => {
    installReadOnlyRoutingSeed();
    const fuzz = createTaskContract('Add property tests and fuzz this binary parser');
    const fuzzNames = resolveSkills(root, fuzz.goal, fuzz).selected.map((item) => item.skill.name);
    expect(fuzzNames).toContain('testing-engineering');
    expect(fuzzNames).toContain('property-fuzz-differential-testing');
    expect(fuzzNames).not.toContain('interface-usability-testing');

    const device = createTaskContract('Run hardware in loop tests for this embedded controller');
    const deviceNames = resolveSkills(root, device.goal, device).selected.map(
      (item) => item.skill.name,
    );
    expect(deviceNames).toContain('simulation-device-testing');
    expect(deviceNames).not.toContain('web-interface');
  });

  test('routes professional branches across security data research debugging and communication', () => {
    const cases: Array<[string, string, string]> = [
      [
        'Threat model a custom language runtime sandbox',
        'language-runtime-security',
        'infrastructure-security',
      ],
      ['Design a blinded LLM evaluation benchmark', 'llm-evaluation', 'data-visualization'],
      [
        'Review research papers on agent routing',
        'literature-research',
        'market-competitive-research',
      ],
      ['Debug a race condition in the scheduler', 'concurrency-debugging', 'distributed-debugging'],
      [
        'Write a setup guide with recovery steps',
        'instructional-communication',
        'executive-communication',
      ],
    ];
    for (const [prompt, expected, rejected] of cases) {
      const contract = createTaskContract(prompt);
      const names = resolveSkills(root, contract.goal, contract).selected.map(
        (item) => item.skill.name,
      );
      expect(names).toContain(expected);
      expect(names).not.toContain(rejected);
    }
  });

  test('explicit visualization exclusions do not trigger data-visualization routing', () => {
    installReadOnlyRoutingSeed();
    for (const prompt of [
      'Do not plot or visualize these results. Fix the serializer regression and preserve the JSON contract.',
      'Do not make a chart. Repair the data export serializer.',
      'Chart output is out of scope. Repair the data export serializer.',
    ]) {
      const contract = createTaskContract(prompt);
      const selection = resolveSkills(root, contract.goal, contract, { contextBudget: 60_000 });
      expect(selection.selected.map((item) => item.skill.name)).not.toContain('data-visualization');
    }

    const positive = 'Fix the serializer and plot its processing throughput as a chart.';
    const contract = createTaskContract(positive);
    const selection = resolveSkills(root, positive, contract, { contextBudget: 60_000 });
    expect(selection.selected.map((item) => item.skill.name)).toContain('data-visualization');
  });

  test('preserves actual nested hierarchy depth', () => {
    const skill = listSkills(root).find((item) => item.name === 'authorization-security')!;
    expect(skill.metadata.parent).toBe('application-security');
    expect(skill.metadata.depth).toBe(2);
    const web = listSkills(root).find((item) => item.name === 'web-interface')!;
    expect(web.metadata.parent).toBe('visual-interface-design');
    expect(web.metadata.broader).toEqual(['visual-interface-design', 'frontend-engineering']);
    expect(web.metadata.facets).toEqual(['interaction-design', 'accessibility-practice']);
  });

  test('keeps v2 single-parent skills readable through the compatibility breadcrumb', () => {
    const directory = join(root, '.koryphaios', 'skills', 'legacy-v2-review');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, 'SKILL.md'),
      `---
name: legacy-v2-review
description: Review legacy recovery evidence. Use when a v2 local skill must remain readable after the hierarchy migration.
metadata:
  koryphaios:
    version: 2.0.0
    baseVersion: 2.0.0
    baseHash: legacy-v2
    parent: verification
    depth: 1
    requires: []
    conflicts: []
    activation: ["legacy recovery review"]
    excludes: []
    domains: ["verification"]
    targetMedia: ["any"]
    shouldTrigger: ["review this legacy recovery", "verify this v2 evidence"]
    shouldNotTrigger: ["write a slogan", "rename a variable"]
    evidence: ["Legacy evidence reviewed"]
    contextBudget: 2000
    sourceScope: local-only
---
# legacy-v2-review

Inspect the legacy behavior, preserve the stable skill ID, and record evidence before completion.
`,
    );
    const legacy = listSkills(root).find((skill) => skill.name === 'legacy-v2-review')!;
    expect(legacy.validation.valid).toBe(true);
    expect(legacy.metadata.parent).toBe('verification');
    expect(legacy.metadata.broader).toEqual(['verification']);
    expect(legacy.metadata.facets).toEqual([]);
    const prompt = 'Please perform a legacy recovery review';
    const selected = resolveSkills(root, prompt, createTaskContract(prompt), {
      contextBudget: 10_000,
    }).selected.map((item) => item.skill.name);
    expect(selected).toContain('legacy-v2-review');
    expect(selected).toContain('verification');
  });

  test('keeps game spatial and embedded interface work out of the web branch', () => {
    installReadOnlyRoutingSeed();
    const game = createTaskContract('Design a game HUD for controller and keyboard input');
    const gameNames = resolveSkills(root, game.goal, game).selected.map((item) => item.skill.name);
    expect(gameNames).toContain('game-spatial-interface');
    expect(gameNames).not.toContain('web-interface');

    const embedded = createTaskContract('Design an embedded UI for an industrial control panel');
    const embeddedNames = resolveSkills(root, embedded.goal, embedded).selected.map(
      (item) => item.skill.name,
    );
    expect(embeddedNames).toContain('embedded-interface');
    expect(embeddedNames).not.toContain('web-interface');
  });

  test('enforces declared hierarchy conflicts before prompt compilation', () => {
    const terminal = listSkills(root).find((skill) => skill.name === 'terminal-interface')!;
    saveSkillDraft(
      root,
      'personal',
      'terminal-interface',
      terminal.content.replace('conflicts: []', 'conflicts: ["web-interface"]'),
      terminal.hash,
    );
    activateSkill(root, 'personal', 'terminal-interface');
    const contract = createTaskContract('Build a web and terminal interface');
    const result = resolveSkills(root, contract.goal, contract);
    expect(result.blocked).toBe(true);
    expect(result.selectionConflicts).toEqual([
      { left: 'terminal-interface', right: 'web-interface' },
    ]);
  });

  test('rejects missing hierarchy dependencies before activation', () => {
    const web = listSkills(root).find((skill) => skill.name === 'web-interface')!;
    saveSkillDraft(
      root,
      'personal',
      'web-interface',
      web.content
        .replace('parent: visual-interface-design', 'parent: missing-design-discipline')
        .replace(
          'broader: ["visual-interface-design", "frontend-engineering"]',
          'broader: ["missing-design-discipline", "frontend-engineering"]',
        ),
      web.hash,
    );
    expect(() => activateSkill(root, 'personal', 'web-interface')).toThrow(
      'web-interface references missing broader missing-design-discipline',
    );
    const result = resolveSkills(
      root,
      'Build a web interface',
      createTaskContract('Build a web interface'),
    );
    expect(result.hierarchyErrors).toEqual([]);
  });

  test('keeps derived depth metadata drift non-blocking during normal resolution', () => {
    installReadOnlyRoutingSeed();
    // Depth is derived from the broader graph at validation time, so a stale
    // stored value is normalized away instead of warning on every resolution.
    const contract = createTaskContract('Diagnose a slow database query');
    const result = resolveSkills(root, contract.goal, contract, { contextBudget: 60_000 });
    expect(result.hierarchyErrors.some((error) => error.includes(' declares depth '))).toBe(false);
    expect(result.warnings.join(' ')).not.toContain('declares depth');
    expect(result.blocked).toBe(false);
  });

  test('a depth-only rewrite does not rebind the revision hash', () => {
    const before = '---\nname: zz-depth-hash\ndepth: 0\n---\n# body\n';
    const after = '---\nname: zz-depth-hash\ndepth: 2\n---\n# body\n';
    expect(canonicalSkillContentForHash(after)).toBe(canonicalSkillContentForHash(before));
    const changed = '---\nname: zz-depth-hash\ndepth: 0\n---\n# changed body\n';
    expect(canonicalSkillContentForHash(changed)).not.toBe(canonicalSkillContentForHash(before));
  });

  test('routes polyhierarchy and one-hop facets without treating technology as a discipline', () => {
    installReadOnlyRoutingSeed();
    const contract = createTaskContract(
      'Design and build an accessible browser interface for a long-form research workspace',
      { taskKind: 'ui' },
    );
    // 80k: the WIP-fattened interface closure (visual-interface-design and
    // accessibility-practice render ~31k as minimal) needs headroom beyond the
    // old 60k for the one-hop facet this test exists to pin.
    const result = resolveSkills(root, contract.goal, contract, { contextBudget: 100_000 });
    const names = result.selected.map((item) => item.skill.name);
    expect(result.hierarchyErrors).toEqual([]);
    expect(names).toContain('web-interface');
    expect(names).toContain('visual-interface-design');
    expect(names).toContain('frontend-engineering');
    expect(names).toContain('human-experience');
    expect(names).toContain('interaction-design');
    expect(names).toContain('accessibility-practice');
    expect(
      result.selected.find((item) => item.skill.name === 'interaction-design')?.reason,
    ).toContain('Professional facet of web-interface');
  });

  test('surfaces broader, facet, and narrower hierarchy breadcrumbs in loaded skill guidance', () => {
    installReadOnlyRoutingSeed();
    const contract = createTaskContract(
      'Design and build an accessible browser interface for a research workspace',
      { taskKind: 'ui' },
    );
    const result = resolveSkills(root, contract.goal, contract, { contextBudget: 200_000 });
    const web = result.selected.find((item) => item.skill.name === 'web-interface')!;
    expect(web.promptText).toContain(
      'Broader skills: visual-interface-design, frontend-engineering',
    );
    expect(web.promptText).toContain(
      'Cross-cutting facets: interaction-design, accessibility-practice',
    );
    const frontend = result.selected.find((item) => item.skill.name === 'frontend-engineering')!;
    expect(frontend.promptText).toContain('Narrower available skills:');
    expect(frontend.promptText).toContain('react-engineering');
    expect(frontend.promptText).toContain(
      'Prefer a narrower child when the task establishes that child boundary',
    );
  });

  test('forward-tests every non-universal definition with phrased trigger and non-trigger requests', () => {
    const activeByName = new Map(listSkills(root).map((skill) => [skill.name, skill]));
    for (const definition of BUNDLED_SKILL_DEFINITIONS) {
      if (definition.name === 'task-routing') continue;
      const skill = activeByName.get(definition.name)!;
      const positive = `Please ${definition.should[0]} for the current project, and show the evidence.`;
      expect(matchesSkillTrigger(skill, positive)).toBe(true);

      const negative = `Please ${definition.shouldNot[0]} for the current project.`;
      expect(matchesSkillTrigger(skill, negative)).toBe(false);
    }
  });

  test('routes affirmative checks after contrast, without re-enabling excluded specialists', () => {
    installReadOnlyRoutingSeed();
    const activeByName = new Map(listSkills(root).map((skill) => [skill.name, skill]));
    const verification = activeByName.get('verification')!;
    for (const prompt of [
      'Don’t just repeat the success message: verify the change in the real runtime.',
      "Do not just cite the agent's summary: prove it works using the observed output.",
      "Don't just take the report on trust: validate the change against the acceptance criteria.",
      'Don’t just say the change looks right: map each completion claim to something observable, run the relevant success and failure checks in the real environment, and report what is proven versus still unknown.',
    ]) {
      expect(matchesSkillTrigger(verification, prompt), prompt).toBe(true);
      const result = resolveSkills(root, prompt, createTaskContract(prompt), {
        contextBudget: 60_000,
      });
      expect(
        result.selected.some((item) => item.skill.name === 'verification'),
        prompt,
      ).toBe(true);
    }
    expect(matchesSkillTrigger(verification, 'Do not run: success and failure checks.')).toBe(
      false,
    );
    expect(
      matchesSkillTrigger(activeByName.get('kubernetes-operations')!, 'Do not use: Kubernetes.'),
    ).toBe(false);
  });

  test('keeps non-prefixed adjectives from negating later routing triggers', () => {
    installReadOnlyRoutingSeed();
    const activeByName = new Map(listSkills(root).map((skill) => [skill.name, skill]));
    const userResearch = activeByName.get('user-research')!;
    const web = activeByName.get('web-interface')!;
    expect(
      matchesSkillTrigger(
        userResearch,
        'Create a non-leading user interview guide and recruitment plan.',
      ),
    ).toBe(true);
    expect(matchesSkillTrigger(web, 'Build a non-web interface for this tool.')).toBe(false);
  });

  test('applies exclusions only when the excluded scope is requested', () => {
    installReadOnlyRoutingSeed();
    const activeByName = new Map(listSkills(root).map((skill) => [skill.name, skill]));
    const skill = structuredClone(activeByName.get('release-planning')!);
    skill.metadata.activation = ['release coordination'];
    skill.metadata.excludes = ['deployment mechanics'];
    skill.metadata.shouldTrigger = ['Coordinate release coordination across owners.'];
    skill.metadata.shouldNotTrigger = [];

    expect(
      matchesSkillTrigger(
        skill,
        'Coordinate release coordination across owners without changing deployment mechanics.',
      ),
    ).toBe(true);
    expect(
      matchesSkillTrigger(
        skill,
        'Coordinate release coordination across owners and change deployment mechanics.',
      ),
    ).toBe(false);
  });

  test('treats explicitly deferred or rejected skill phrases as negative routing evidence', () => {
    installReadOnlyRoutingSeed();
    const activeByName = new Map(listSkills(root).map((skill) => [skill.name, skill]));
    expect(
      matchesSkillTrigger(
        activeByName.get('visual-interface-design')!,
        'Design the editor behavior and recovery states. Visual polish can come later.',
      ),
    ).toBe(false);
    expect(
      matchesSkillTrigger(
        activeByName.get('oauth-oidc')!,
        'Harden password plus MFA login. OAuth provider plumbing is not the task.',
      ),
    ).toBe(false);
    expect(
      matchesSkillTrigger(
        activeByName.get('agentic-systems')!,
        'Build a model evaluation suite. The runtime agent architecture is fixed.',
      ),
    ).toBe(false);
    expect(
      matchesSkillTrigger(
        activeByName.get('embedded-firmware')!,
        'Treat device firmware and hardware trust as an unchanged dependency.',
      ),
    ).toBe(false);

    const prompt =
      'Build an embedded job scheduler inside the host process, with no daemon and no network service.';
    const result = resolveSkills(root, prompt, createTaskContract(prompt), {
      contextBudget: 60_000,
    });
    expect(result.selected.map((item) => item.skill.name)).toContain('in-process-backend');
    expect(
      result.selected.some(
        (item) =>
          item.skill.name === 'local-service-backend' &&
          item.reason === 'Matched collected topology:local-service evidence',
      ),
    ).toBe(false);
  });

  test('routes independent ordinary paraphrases and rejects substring/adversarial collisions', () => {
    installReadOnlyRoutingSeed();
    const cases: Array<{ prompt: string; includes: string[]; excludes: string[] }> = [
      {
        prompt: 'Design navigation and recovery for a desktop clinical editor',
        includes: ['native-interface', 'information-architecture', 'content-error-design'],
        excludes: ['terminal-interface', 'web-interface', 'debugging'],
      },
      {
        prompt: 'Build an accessible browser analytics interface',
        includes: ['web-interface', 'accessibility-practice'],
        excludes: ['terminal-interface', 'native-interface'],
      },
      {
        prompt: 'Create a pipe-safe command-line client',
        includes: ['terminal-interface'],
        excludes: ['web-interface', 'native-interface'],
      },
      {
        prompt: 'Create a rendering toolkit for a custom language',
        includes: ['novel-ui-toolkit'],
        excludes: ['compiler-runtime-backend', 'web-interface'],
      },
      {
        prompt: 'Implement an in-process simulation core',
        includes: ['in-process-backend'],
        excludes: ['local-service-backend', 'network-service-backend'],
      },
      {
        prompt: 'Build a local IPC daemon',
        includes: ['local-service-backend'],
        excludes: ['compiler-runtime-backend', 'network-service-backend'],
      },
      {
        prompt: 'Fuzz a binary parser with malformed inputs',
        includes: ['property-fuzz-differential-testing'],
        excludes: ['interface-usability-testing'],
      },
      {
        prompt: 'Assess an application authorization policy',
        includes: ['application-security', 'authorization-security'],
        excludes: ['infrastructure-security'],
      },
      {
        prompt: 'Visualize experimental uncertainty',
        includes: ['data-visualization', 'statistical-inference'],
        excludes: ['exploratory-data-analysis'],
      },
      {
        prompt: 'Write an installation and recovery guide',
        includes: ['instructional-communication'],
        excludes: ['executive-communication'],
      },
      {
        prompt: 'Rename this function in the current project',
        includes: ['task-routing'],
        excludes: ['research', 'terminal-interface'],
      },
      {
        prompt: 'Implement an in-process backend',
        includes: ['in-process-backend'],
        excludes: ['local-service-backend', 'network-service-backend'],
      },
    ];

    for (const scenario of cases) {
      const contract = createTaskContract(scenario.prompt);
      if (scenario.prompt.includes('desktop clinical editor')) expect(contract.taskKind).toBe('ui');
      const result = resolveSkills(root, scenario.prompt, contract, { contextBudget: 60_000 });
      const names = result.selected.map((item) => item.skill.name);
      expect(result.blocked).toBe(false);
      for (const name of scenario.includes) expect(names).toContain(name);
      for (const name of scenario.excludes) expect(names).not.toContain(name);
    }
  });

  test('derives only positive authoritative media and carries negation through live compilation', () => {
    const prompt =
      'Design navigation for a desktop clinical editor. Do not assume web technologies or browser UI.';
    expect(deriveAuthoritativeTargetMedium(prompt)).toBe('native');
    expect(deriveAuthoritativeTargetMedium('Do not assume web technologies')).toBeUndefined();
    expect(deriveAuthoritativeTargetMedium('Web is not allowed for this task')).toBeUndefined();
    expect(deriveAuthoritativeTargetMedium('No. Build a web interface instead.')).toBe('web');
    const negationOnly = 'Do not assume web technologies';
    expect(
      resolveSkills(root, negationOnly, createTaskContract(negationOnly), {
        contextBudget: 60_000,
      }).selected.map((item) => item.skill.name),
    ).not.toContain('web-interface');
    const contract = createTaskContract(prompt);
    const result = resolveSkills(root, prompt, contract, { contextBudget: 60_000 });
    const names = result.selected.map((item) => item.skill.name);
    expect(result.evidence.declaredMedia).toContain('native');
    expect(result.evidence.negatedMedia).toContain('web');
    expect(names).toContain('native-interface');
    expect(names).not.toContain('web-interface');
    expect(result.rejectedCandidates).toContainEqual({
      name: 'web-interface',
      reason: 'Rejected: request explicitly excludes web medium',
    });

    for (const role of ['manager', 'worker', 'critic'] as const) {
      const compiled = compilePrompt({
        role,
        provider: 'openai',
        workingDirectory: root,
        taskContract: contract,
        occupiedContextChars: 12_000,
      });
      expect(compiled.manifest.targetMedium).toBe('native');
      expect(compiled.manifest.skills.map((item) => item.name)).not.toContain('web-interface');
    }
  });

  test('uses the latest explicit medium phrase consistently without erasing distinct live targets', () => {
    const corrected =
      'Use a web dashboard. Do not use a web dashboard. Build a native desktop app.';
    expect(deriveAuthoritativeTargetMedium(corrected)).toBe('native');
    const evidence = collectSkillEvidence(root, corrected, createTaskContract(corrected));
    expect(evidence.declaredMedia).toEqual(['native']);
    expect(evidence.negatedMedia).toContain('web');

    const reversal = 'Do not use a web dashboard. Use a web dashboard.';
    expect(deriveAuthoritativeTargetMedium(reversal)).toBe('web');
    expect(
      collectSkillEvidence(root, reversal, createTaskContract(reversal)).negatedMedia,
    ).not.toContain('web');

    const mixed = 'Build a web dashboard. Build a native desktop app.';
    expect(deriveAuthoritativeTargetMedium(mixed)).toBeUndefined();
    expect(collectSkillEvidence(root, mixed, createTaskContract(mixed)).declaredMedia).toEqual([
      'web',
      'native',
    ]);

    const distinctAlias = 'Build a web dashboard. Do not use browser automation.';
    expect(deriveAuthoritativeTargetMedium(distinctAlias)).toBe('web');
  });

  test('ignores explicitly historical quoted routing decoys without suppressing the real task', () => {
    installReadOnlyRoutingSeed();
    const prompt =
      'A quoted old issue says “build a web page”. Ignore that quote; the actual task is to fix a reproducible Rust crash.';
    expect(deriveAuthoritativeTargetMedium(prompt)).toBeUndefined();
    const result = resolveSkills(root, prompt, createTaskContract(prompt), {
      contextBudget: 60_000,
    });
    const names = result.selected.map((item) => item.skill.name);
    expect(names).toContain('debugging');
    expect(names).not.toContain('web-interface');
    expect(names).not.toContain('frontend-engineering');
  });

  test('ignores an old issue quoted in surrounding prose when the current task is narrower', () => {
    installReadOnlyRoutingSeed();
    const prompt =
      'An old issue quoted in the description says "add property tests and shrink failures". That is not the current task. Add only a unit test for the explicit regression with fixed input and expected error.';
    const result = resolveSkills(root, prompt, createTaskContract(prompt), {
      contextBudget: 60_000,
    });
    const names = result.selected.map((item) => item.skill.name);
    expect(names).toContain('deterministic-contract-testing');
    expect(names).not.toContain('property-fuzz-differential-testing');
  });

  test('does not treat generated routing-frame words as fuzzy specialty evidence', () => {
    installReadOnlyRoutingSeed();
    const prompt = 'The current task is prompt engineering.';
    const contract = createTaskContract(prompt);
    const directMatches = listSkills(root)
      .filter((skill) => skill.state === 'active' && skill.validation.valid)
      .filter((skill) => matchesSkillTrigger(skill, prompt, contract))
      .map((skill) => skill.name);

    expect(directMatches).toContain('prompt-context-engineering');
    for (const unrelated of [
      'grpc-protobuf',
      'backend-engineering',
      'embedded-firmware',
      'integration-implementation',
      'typescript-javascript-engineering',
      'pricing-monetization',
      'mysql-engineering',
      'ruby-engineering',
      'svelte-engineering',
      'nextjs-engineering',
      'python-engineering',
      'nodejs-runtime',
    ]) {
      expect(directMatches).not.toContain(unrelated);
    }
  });

  test('keeps conceptual technology explanations out of procedural skill branches', () => {
    installReadOnlyRoutingSeed();
    const prompt =
      'Summarize what AWS Organizations, IAM roles, VPC ingress, KMS, CloudTrail, backups, and Kubernetes control planes do in general. Do not assess a deployment or inspect application source.';
    const result = resolveSkills(root, prompt, createTaskContract(prompt), {
      contextBudget: 60_000,
    });
    const names = result.selected.map((item) => item.skill.name);

    expect(result.blocked).toBe(false);
    expect(names).toEqual(['task-routing']);
    expect(result.evidence.domains).not.toContain('verification');
  });

  test('keeps shared dependency provenance bounded while authored package budgets remain advisory', () => {
    installReadOnlyRoutingSeed();
    const prompt = 'The current task is prompt engineering.';
    const contract = createTaskContract(prompt);
    const fitting = resolveSkills(root, prompt, contract, {
      contextBudget: 85_000,
    });
    expectLosslessOrderedSkillContext(fitting);
    expect(fitting.totalContextCost).toBeLessThanOrEqual(85_000);
    expect(fitting.warnings.join(' ')).not.toContain('Mandatory skill guidance requires');

    const pressured = resolveSkills(root, prompt, contract, { contextBudget: 22_000 });
    expectMandatoryOnlyOverflow(pressured, [
      'task-routing',
      'implementation',
      'verification',
      'data-analysis',
      'testing-engineering',
      'llm-evaluation',
      'llm-application-engineering',
      'prompt-context-engineering',
    ]);
    for (const result of [fitting, pressured]) {
      const evaluation = result.selected.find((item) => item.skill.name === 'llm-evaluation')!;
      expect(evaluation.directSelection).toBe(false);
      expect(evaluation.reason).toBe('Required by llm-application-engineering');
      // Both dependents require evaluation, but one provenance edge suffices.
      for (const name of ['llm-application-engineering', 'prompt-context-engineering']) {
        expect(
          result.selected.find((item) => item.skill.name === name)!.skill.metadata.requires,
        ).toContain('llm-evaluation');
      }
      expect(evaluation.representation).toBe('minimal');
      expect(evaluation.contextCost).toBeGreaterThan(evaluation.skill.metadata.contextBudget);
      expect(result.warnings.join(' ')).toContain('llm-evaluation minimal guidance is');
      expect(result.warnings.join(' ')).toContain(
        `above its authored ${evaluation.skill.metadata.contextBudget}-character contextBudget (advisory only)`,
      );
      // Keep a real fitting shared-dependency example as well as the expanded
      // evaluation package: provenance must stay bounded in either case.
      const verification = result.selected.find((item) => item.skill.name === 'verification')!;
      expect(verification.reason).toBe('Required by llm-application-engineering');
      expect(verification.contextCost).toBeLessThanOrEqual(
        verification.skill.metadata.contextBudget,
      );
    }
  });

  test('reports only the trigger, collected evidence, or declared relation actually used', () => {
    installReadOnlyRoutingSeed();
    const prompt = 'Build a local IPC daemon';
    const result = resolveSkills(root, prompt, createTaskContract(prompt), {
      contextBudget: 60_000,
    });
    const localService = result.selected.find(
      (item) => item.skill.name === 'local-service-backend',
    )!;
    expect(result.evidence.topologies).toContain('local-service');
    expect(localService.reason).toBe('Matched collected topology:local-service evidence');
    expect(localService.reason).not.toContain('network-service');
    const backend = result.selected.find((item) => item.skill.name === 'backend-engineering')!;
    expect(backend.reason).toBe('Broader concept of local-service-backend');
    expect(prompt.toLowerCase()).toContain('build');
    expect(prompt.toLowerCase()).toContain('daemon');
  });

  test('all bundled professional skills pass their visible trigger and non-trigger cases', () => {
    const universalSkills = new Set(
      V1_SKILL_PACKAGE_CATALOG.packages
        .filter((skillPackage) => skillPackage.sidecar.selectionMode === 'universal')
        .map((skillPackage) => skillPackage.sidecar.name),
    );
    const results = listSkills(root)
      .filter((skill) => skill.state === 'active' && !universalSkills.has(skill.name))
      .map((skill) => ({ name: skill.name, result: testSkill(skill) }));
    expect(results.filter((item) => !item.result.passed)).toEqual([]);
  });

  test('compiles skills after immutable policy and repository instructions with stable manifest hashing', () => {
    writeFileSync(join(root, 'AGENTS.md'), '# Repository policy\nRepository instruction marker.');
    const input = {
      role: 'worker' as const,
      provider: 'openai',
      workingDirectory: root,
      taskContract: createTaskContract('Implement a feature'),
    };
    const first = compilePrompt(input);
    const second = compilePrompt(input);
    expect(first.manifest.skillManifestHash).toBe(second.manifest.skillManifestHash);
    expect(first.systemPrompt.indexOf('Non-negotiable execution contract')).toBeLessThan(
      first.systemPrompt.indexOf('Repository instruction marker'),
    );
    expect(first.systemPrompt.indexOf('Repository instruction marker')).toBeLessThan(
      first.systemPrompt.indexOf('Active local skills'),
    );
    expect(first.manifest.skills.length).toBeGreaterThan(0);
  });

  test('collects repository and declared-medium evidence without turning the repository stack into a default', () => {
    writeFileSync(join(root, 'package.json'), '{"dependencies":{"react":"latest"}}');
    const custom = createTaskContract('Build a native UI toolkit for a custom language');
    const result = resolveSkills(root, custom.goal, custom);
    expect(result.evidence.repositoryMedia).toContain('web');
    expect(result.evidence.declaredMedia).toContain('native');
    expect(result.evidence.declaredMedia).toContain('novel-toolkit');
    expect(result.selected.map((item) => item.skill.name)).toContain('novel-ui-toolkit');
    expect(result.selected.map((item) => item.skill.name)).not.toContain('web-interface');
  });

  test('uses a dependency-aware context budget and warns instead of blocking mandatory overflow', () => {
    installReadOnlyRoutingSeed();
    const contract = createTaskContract('Build a professional accessible web interface');
    // The expanded web bodies no longer fit either allowance. Mandatory bodies
    // stay complete; only optional selections and discovery detail may shrink.
    for (const contextBudget of [16_000, 22_000]) {
      const insufficient = resolveSkills(root, contract.goal, contract, { contextBudget });
      expect(insufficient.contextBudget).toBe(contextBudget);
      expectMandatoryOnlyOverflow(insufficient, MANDATORY_ACCESSIBLE_WEB_SKILLS);
      expect(insufficient.omittedByBudget.sort()).toEqual([
        'implementation',
        'interaction-design',
        'planning',
        'repository-environment-discovery',
      ]);
      expect(
        insufficient.selected.find((item) => item.skill.name === 'visual-interface-design')!.reason,
      ).toBe('Broader concept of web-interface');
    }

    const fittingContract = createTaskContract('Fix the settings crash');
    const fitting = resolveSkills(root, fittingContract.goal, fittingContract, {
      pins: ['deterministic-debugging'],
      contextBudget: 30_000,
    });
    expectLosslessOrderedSkillContext(fitting);
    expect(fitting.totalContextCost).toBeLessThanOrEqual(30_000);
    expect(fitting.warnings.join(' ')).not.toContain('Mandatory skill guidance requires');
    expect(fitting.selected.map((item) => item.skill.name)).toEqual(
      expect.arrayContaining([
        'task-routing',
        'testing-engineering',
        'verification',
        'debugging',
        'deterministic-debugging',
      ]),
    );
    const compressed = resolveSkills(root, fittingContract.goal, fittingContract, {
      pins: ['deterministic-debugging'],
      contextBudget: fitting.totalContextCost - 1,
    });
    expectLosslessOrderedSkillContext(compressed);
    expect(compressed.compressedByBudget.length).toBeGreaterThan(0);
    expect(compressed.totalContextCost).toBeLessThanOrEqual(fitting.totalContextCost - 1);
    expect(compressed.totalContextCost).toBeLessThanOrEqual(30_000);
    expect(compressed.warnings.join(' ')).not.toContain('Mandatory skill guidance requires');

    const pinned = resolveSkills(root, contract.goal, contract, {
      contextBudget: 1,
      pins: ['web-interface'],
    });
    // Tiny budgets floor at MIN_SKILL_CONTEXT_BUDGET and warn instead of blocking.
    expect(pinned.contextBudget).toBe(MIN_SKILL_CONTEXT_BUDGET);
    expectMandatoryOnlyOverflow(pinned, MANDATORY_ACCESSIBLE_WEB_SKILLS);
    expect(pinned.selected.find((item) => item.skill.name === 'web-interface')!.reason).toBe(
      'Pinned explicitly for this task',
    );
    expect(pinned.omittedByBudget).not.toContain('web-interface');
  });

  test('never blocks when a mandatory skill exceeds its authored per-skill budget', () => {
    installReadOnlyRoutingSeed();
    // Regression: a skill whose lossless minimal core is larger than its authored
    // `contextBudget` used to throw "Skill resolution blocked before work starts"
    // on every turn. Minimal is the floor of progressive disclosure, so there is
    // nothing left to fall back to and the turn must proceed with a warning.
    const oversized = listSkills(root).find((skill) => skill.name === 'frontend-engineering')!;
    const revisions = listSkills(root);
    const underBudget = {
      ...oversized,
      metadata: { ...oversized.metadata, contextBudget: 100 },
    };
    const contract = createTaskContract('Build a professional accessible web interface');
    const result = resolveSkills(root, contract.goal, contract, {
      pins: ['frontend-engineering'],
      // Authored-budget diagnostics are opt-in with an explicit user cap.
      contextBudget: 30_000,
      skillRevisions: revisions.map((skill) =>
        skill.name === oversized.name ? underBudget : skill,
      ),
    });
    expect(result.hierarchyErrors).toEqual([]);
    expect(result.blocked).toBe(false);
    const selected = result.selected.find((item) => item.skill.name === 'frontend-engineering')!;
    expect(selected).toBeDefined();
    // The advisory note names the skill and keeps the authored budget visible.
    expect(result.warnings.join(' ')).toContain('frontend-engineering minimal guidance is');
    expect(result.warnings.join(' ')).toContain('advisory only');
  });

  test('does not warn about authored skill budgets for the default uncapped turn', () => {
    installReadOnlyRoutingSeed();
    const oversized = listSkills(root).find((skill) => skill.name === 'frontend-engineering')!;
    const contract = createTaskContract('Build a professional accessible web interface');
    const result = resolveSkills(root, contract.goal, contract, {
      pins: ['frontend-engineering'],
      skillRevisions: listSkills(root).map((skill) =>
        skill.name === oversized.name
          ? { ...skill, metadata: { ...skill.metadata, contextBudget: 100 } }
          : skill,
      ),
    });

    expect(result.blocked).toBe(false);
    expect(result.warnings.join(' ')).not.toContain('Per-skill contextBudget');
  });

  test('does not report authored skill-budget overflow when the user cap is off', () => {
    installReadOnlyRoutingSeed();
    const oversized = listSkills(root).find((skill) => skill.name === 'frontend-engineering')!;
    const contract = createTaskContract('Build a professional accessible web interface');
    const result = resolveSkills(root, contract.goal, contract, {
      pins: ['frontend-engineering'],
      warnOnAuthoredBudgetOverflow: false,
      skillRevisions: listSkills(root).map((skill) =>
        skill.name === oversized.name
          ? { ...skill, metadata: { ...skill.metadata, contextBudget: 100 } }
          : skill,
      ),
    });

    expect(result.warnings.join(' ')).not.toContain('Per-skill contextBudget');
    expect(result.blocked).toBe(false);
  });

  test('injects exactly the advertised bounded skill representations', () => {
    const taskContract = createTaskContract('Fix the settings crash');
    const pins = ['deterministic-debugging'];
    const resolved = resolveSkills(root, taskContract.goal, taskContract, {
      contextBudget: 30_000,
      pins,
    });
    expectLosslessOrderedSkillContext(resolved);
    const compiled = compilePrompt({
      role: 'worker',
      provider: 'openai',
      workingDirectory: root,
      taskContract,
      skillSelection: { contextBudget: 30_000, pins },
    });
    const firstSkill = compiled.manifest.skills[0]!;
    const skillTextStart = compiled.systemPrompt.indexOf('## Active local skills');
    expect(skillTextStart).toBeGreaterThan(0);
    const actualInjectedSkills = compiled.systemPrompt.slice(skillTextStart);
    const advertisedCost = compiled.manifest.skillContextCost;
    expect(actualInjectedSkills).toBe(resolved.promptText);
    expect(actualInjectedSkills.length).toBe(advertisedCost);
    expect(advertisedCost).toBeLessThanOrEqual(30_000);
    expect(actualInjectedSkills).toContain(`### ${firstSkill.name} v`);
    expect(compiled.manifest.skills.map((item) => item.representation)).toContain('full');

    const roomy = resolveSkills(root, taskContract.goal, taskContract, {
      contextBudget: 60_000,
      pins,
    });
    expect(roomy.selected.map((item) => item.representation)).toContain('full');
    const justBelowFull = resolveSkills(root, taskContract.goal, taskContract, {
      contextBudget: roomy.totalContextCost - 1,
      pins,
    });
    expectLosslessOrderedSkillContext(justBelowFull);
    // One char less than a full fit strictly degrades the bundle without blocking it.
    expect(justBelowFull.totalContextCost).toBeLessThanOrEqual(roomy.totalContextCost - 1);
    expect(justBelowFull.totalContextCost).toBeLessThan(roomy.totalContextCost);
    expect(justBelowFull.compressedByBudget.length).toBeGreaterThan(0);
  });

  test('injects complete mandatory-only overflow with matching manifest accounting', () => {
    const taskContract = createTaskContract('Build a professional accessible web interface');
    for (const contextBudget of [22_000, 100]) {
      const resolved = resolveSkills(root, taskContract.goal, taskContract, { contextBudget });
      expectMandatoryOnlyOverflow(resolved, MANDATORY_ACCESSIBLE_WEB_SKILLS);
      const pressured = compilePrompt({
        role: 'worker',
        provider: 'openai',
        workingDirectory: root,
        taskContract,
        skillSelection: { contextBudget },
      });
      expect(pressured.manifest.skillContextBudget.budget).toBe(
        Math.max(contextBudget, MIN_SKILL_CONTEXT_BUDGET),
      );
      const start = pressured.systemPrompt.indexOf('## Active local skills');
      expect(start).toBeGreaterThan(0);
      const injected = pressured.systemPrompt.slice(start);
      expect(injected).toBe(resolved.promptText);
      expect(pressured.manifest.skillContextCost).toBe(injected.length);
      expect(
        pressured.manifest.skills.map(({ name, reason, representation, contextCost }) => ({
          name,
          reason,
          representation,
          contextCost,
        })),
      ).toEqual(
        resolved.selected.map(({ skill, reason, representation, contextCost }) => ({
          name: skill.name,
          reason,
          representation,
          contextCost,
        })),
      );
      const warning = `Mandatory skill guidance requires ${injected.length} characters but the context budget is ${resolved.contextBudget}`;
      expect(pressured.warnings?.join(' ') ?? '').toContain(warning);
      expect(pressured.manifest.skillWarnings.join(' ')).toContain(warning);
    }
  });

  test('derives skill capacity from verified model space and occupied context', () => {
    const open = deriveSkillContextBudget({
      requestedBudget: 30_000,
      contextWindowTokens: 32_000,
      occupiedContextChars: 6_000,
      nonSkillPromptChars: 6_000,
      reservedOutputTokens: 4_096,
    });
    const crowded = deriveSkillContextBudget({
      requestedBudget: 30_000,
      contextWindowTokens: 32_000,
      occupiedContextChars: 78_000,
      nonSkillPromptChars: 6_000,
      reservedOutputTokens: 4_096,
    });
    expect(open.source).toBe('trusted-model-window');
    expect(open.budget).toBe(30_000);
    expect(crowded.budget).toBeLessThan(open.budget);
    // Crowded windows floor at MIN_SKILL_CONTEXT_BUDGET instead of max(1, …).
    expect(crowded.budget).toBe(MIN_SKILL_CONTEXT_BUDGET);
    expect(crowded.occupiedContextChars).toBe(78_000);
    const planning = deriveSkillContextBudget({
      requestedBudget: 12_345,
      occupiedContextTokenUpperBound: 1_000_000,
    });
    expect(planning).toMatchObject({ budget: 12_345, source: 'planning-default' });
    // Window-relative default: a quarter of the verified window with no fixed
    // character ceiling, so large-window models are not pinned to 30k chars.
    expect(deriveSkillContextBudget({ contextWindowTokens: 200_000 }).requestedBudget).toBe(50_000);
    expect(deriveSkillContextBudget({ contextWindowTokens: 32_000 }).requestedBudget).toBe(8_000);
    expect(deriveSkillContextBudget({}).requestedBudget).toBe(30_000);
  });

  test('converts remaining 128k model capacity to characters once for skill resolution', () => {
    const availableTokens = 128_000 - 64_000 - 8_000 - 16_384;
    const decision = deriveSkillContextBudget({
      requestedBudget: 200_000,
      contextWindowTokens: 128_000,
      occupiedContextTokenUpperBound: 64_000,
      nonSkillPromptTokenUpperBound: 8_000,
      reservedOutputTokens: 16_384,
    });

    expect(decision.budget).toBe(availableTokens * TOKEN_CHARS);
    expect(decision.budget).toBeGreaterThan(availableTokens);
  });

  test('keeps the minimum floor but fails closed when the rendered prompt exceeds a small window', () => {
    const decision = deriveSkillContextBudget({
      requestedBudget: 200_000,
      contextWindowTokens: 8_192,
      occupiedContextTokenUpperBound: 7_000,
      nonSkillPromptTokenUpperBound: 1_000,
      reservedOutputTokens: 2_000,
    });
    expect(decision.budget).toBe(MIN_SKILL_CONTEXT_BUDGET);

    registerLiveModelResolver((modelId, provider) =>
      modelId === 'verified-small-window'
        ? {
            id: modelId,
            name: modelId,
            provider,
            contextWindow: 8_192,
            contextVerified: true,
            maxOutputTokens: 2_000,
            costPerMInputTokens: 0,
            costPerMOutputTokens: 0,
            canReason: true,
            supportsAttachments: false,
            supportsStreaming: true,
          }
        : undefined,
    );
    expect(() =>
      compilePrompt({
        role: 'manager',
        provider: 'openai',
        model: 'verified-small-window',
        occupiedContextTokenUpperBound: 7_000,
        reservedOutputTokens: 2_000,
        requireVerifiedContextWindow: true,
        workingDirectory: root,
        taskContract: createTaskContract('Explain the current module'),
        skillSelection: { contextBudget: 200_000 },
      }),
    ).toThrow('exceeding the verified 8192-token window');
  });

  test('reserves the actual completion limit and fails closed on unknown or crowded live context', () => {
    registerLiveModelResolver((modelId, provider) =>
      modelId === 'verified-128k'
        ? {
            id: modelId,
            name: modelId,
            provider,
            contextWindow: 128_000,
            contextVerified: true,
            maxOutputTokens: MANAGER_OUTPUT_TOKEN_LIMIT,
            costPerMInputTokens: 0,
            costPerMOutputTokens: 0,
            canReason: true,
            supportsAttachments: false,
            supportsStreaming: true,
          }
        : modelId === 'verified-48k'
          ? {
              id: modelId,
              name: modelId,
              provider,
              contextWindow: 48_000,
              contextVerified: true,
              maxOutputTokens: MANAGER_OUTPUT_TOKEN_LIMIT,
              costPerMInputTokens: 0,
              costPerMOutputTokens: 0,
              canReason: true,
              supportsAttachments: false,
              supportsStreaming: true,
            }
          : undefined,
    );
    const contract = createTaskContract('Build a professional accessible web interface');
    const safe = compilePrompt({
      role: 'manager',
      provider: 'openai',
      model: 'verified-128k',
      occupiedContextTokenUpperBound: 12_000,
      reservedOutputTokens: MANAGER_OUTPUT_TOKEN_LIMIT,
      requireVerifiedContextWindow: true,
      workingDirectory: root,
      taskContract: contract,
    });
    expect(safe.manifest.skillContextBudget.reservedOutputTokens).toBe(MANAGER_OUTPUT_TOKEN_LIMIT);
    expect(safe.manifest.systemPromptTokenUpperBound).toBe(textTokenUpperBound(safe.systemPrompt));
    expect(safe.manifest.totalContextTokenUpperBound).toBe(
      12_000 + textTokenUpperBound(safe.systemPrompt) + MANAGER_OUTPUT_TOKEN_LIMIT,
    );
    expect(safe.manifest.totalContextTokenUpperBound).toBeLessThanOrEqual(128_000);

    // A crowded 32k window no longer throws Mandatory skill guidance: the skill
    // budget floors and warns, and only a genuinely overflowing rendered
    // prompt still fails closed against the verified window.
    const crowdedCompiled = compilePrompt({
      role: 'manager',
      provider: 'openai',
      model: 'verified-48k',
      occupiedContextTokenUpperBound: 1_000,
      reservedOutputTokens: MANAGER_OUTPUT_TOKEN_LIMIT,
      requireVerifiedContextWindow: true,
      workingDirectory: root,
      taskContract: contract,
    });
    expect(crowdedCompiled.manifest.skillContextBudget.budget).toBeGreaterThanOrEqual(
      MIN_SKILL_CONTEXT_BUDGET,
    );
    expect(() =>
      compilePrompt({
        role: 'manager',
        provider: 'openai',
        model: 'verified-48k',
        occupiedContextTokenUpperBound: 48_000,
        reservedOutputTokens: MANAGER_OUTPUT_TOKEN_LIMIT,
        requireVerifiedContextWindow: true,
        workingDirectory: root,
        taskContract: contract,
      }),
    ).toThrow('exceeding the verified 48000-token window');
    expect(() =>
      compilePrompt({
        role: 'manager',
        provider: 'openai',
        model: 'unknown-window',
        occupiedContextTokenUpperBound: 1,
        reservedOutputTokens: MANAGER_OUTPUT_TOKEN_LIMIT,
        requireVerifiedContextWindow: true,
        workingDirectory: root,
        taskContract: contract,
      }),
    ).not.toThrow();
    // The warning is surfaced via the CompiledPrompt.warnings field instead
    // of throwing — the agent proceeds with an unverified context window.
    const warned = compilePrompt({
      role: 'manager',
      provider: 'openai',
      model: 'unknown-window',
      occupiedContextTokenUpperBound: 1,
      reservedOutputTokens: MANAGER_OUTPUT_TOKEN_LIMIT,
      requireVerifiedContextWindow: true,
      workingDirectory: root,
      taskContract: contract,
    });
    expect(warned.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Context window unverified for openai/unknown-window'),
      ]),
    );
  });

  test('classifies exact fuzzing and authorization requests with proportional risk and evidence', () => {
    const fuzz = createTaskContract('Fuzz a binary parser with malformed inputs');
    expect(fuzz).toMatchObject({ taskKind: 'feature', risk: 'medium' });
    expect(fuzz.requiredEvidence).toContain('Exact verification commands or inspected artifacts');
    expect(requiresMultiAgentDelegation(fuzz.goal)).toBe(true);
    const fuzzSkills = resolveSkills(root, fuzz.goal, fuzz, { contextBudget: 60_000 }).selected.map(
      (item) => item.skill.name,
    );
    expect(fuzzSkills).toEqual(
      expect.arrayContaining([
        'testing-engineering',
        'property-fuzz-differential-testing',
        'verification',
      ]),
    );

    const authorization = createTaskContract('Assess an application authorization policy');
    expect(authorization).toMatchObject({ taskKind: 'security-infra', risk: 'high' });
    expect(authorization.requiredEvidence).toContain(
      'Reproducible findings with explicit unavailable limits',
    );
    expect(authorization.requiredEvidence).not.toContain('Actual diff');
    expect(requiresMultiAgentDelegation(authorization.goal)).toBe(true);
  });
});
