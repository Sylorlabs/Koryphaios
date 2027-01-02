import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LoadSkillDetailTool } from '../../tools/skills';
import { compilePrompt, createTaskContract } from '../prompts';
import { previewBlockReason } from '../skill-preview';
import {
  listSkillInvocationCatalog,
  listSkills,
  resolveSkills,
  type SkillResolverResult,
  type SkillRevision,
  type SkillSource,
} from '../skills';

const sharedName = 'zz-owned-invocation-probe';
const alphaOnlyName = 'zz-owned-invocation-alpha-only';
const activation = 'cobalt notebook audit';
const parentInstructionMarker = 'SYNTHETIC_PARENT_INSTRUCTION_MUST_NOT_LOAD';
const markers = {
  alpha: 'SYNTHETIC_ALPHA_NOTE_RECEIPT',
  beta: 'SYNTHETIC_BETA_NOTE_RECEIPT',
  personal: 'SYNTHETIC_PERSONAL_NOTE_RECEIPT',
  alphaOnly: 'SYNTHETIC_ALPHA_ONLY_RECEIPT',
} as const;
const priorHome = process.env.KORYPHAIOS_SKILLS_HOME;
let ownedRoot: string;
let alpha: string;
let beta: string;
let personalHome: string;

function writeLocalSkill(
  root: string,
  source: SkillSource,
  name: string,
  version: string,
  marker: string,
): void {
  const directory =
    source === 'project' ? join(root, '.koryphaios', 'skills', name) : join(root, name);
  mkdirSync(directory, { recursive: true });
  // Genuine ordinary local skill source, not a bundled skill or evaluation
  // artifact. The marker is inert fixture text identifying the exact revision.
  writeFileSync(
    join(directory, 'SKILL.md'),
    `---
name: ${name}
description: Review the supplied synthetic notebook fixture. Use for ${activation}.
metadata:
  koryphaios:
    version: ${version}
    baseVersion: ${version}
    baseHash: ${name}-test
    activation: ["${activation}"]
    invocationMode: user-invoked
    contextBudget: 1000
    sourceScope: local-only
---
# ${name}

Read the supplied synthetic notebook only. Report the ordinary fixture marker ${marker}.
`,
  );
}

beforeAll(() => {
  ownedRoot = mkdtempSync(join(tmpdir(), 'kory-owned-invocation-'));
  alpha = join(ownedRoot, 'alpha');
  beta = join(ownedRoot, 'beta');
  personalHome = join(ownedRoot, 'personal');
  for (const path of [alpha, beta, personalHome]) mkdirSync(path);
  // A repository-root marker is enough for the actual prompt compiler's
  // ancestor boundary. Keep even a regression confined to this owned tree:
  // the parent trap is synthetic and both workspace roots stop before it.
  for (const path of [ownedRoot, alpha, beta]) mkdirSync(join(path, '.git'));
  writeFileSync(join(ownedRoot, 'AGENTS.md'), parentInstructionMarker + '\n');
  process.env.KORYPHAIOS_SKILLS_HOME = personalHome;
  writeLocalSkill(alpha, 'project', sharedName, '1.0.1', markers.alpha);
  writeLocalSkill(beta, 'project', sharedName, '1.0.2', markers.beta);
  writeLocalSkill(personalHome, 'personal', sharedName, '1.0.3', markers.personal);
  writeLocalSkill(alpha, 'project', alphaOnlyName, '1.0.1', markers.alphaOnly);
});

afterAll(() => {
  if (priorHome === undefined) delete process.env.KORYPHAIOS_SKILLS_HOME;
  else process.env.KORYPHAIOS_SKILLS_HOME = priorHome;
  if (ownedRoot) rmSync(ownedRoot, { recursive: true, force: true });
});

function revision(root: string, name: string, source: SkillSource): SkillRevision {
  const matches = listSkills(root).filter(
    (skill) => skill.name === name && skill.source === source && skill.state === 'active',
  );
  expect(matches).toHaveLength(1);
  const skill = matches[0]!;
  expect(skill.validation.valid).toBe(true);
  // These are valid ordinary user-created skills. This does not confer V1
  // package qualification or alter any bundled preview admission rule.
  expect(previewBlockReason(root, skill)).toBeUndefined();
  return skill;
}

function assertPinned(
  resolution: SkillResolverResult,
  expected: SkillRevision,
  marker: string,
): void {
  const selected = resolution.selected.filter((row) => row.skill.name === expected.name);
  expect(selected).toHaveLength(1);
  expect(selected[0]).toMatchObject({
    directSelection: true,
    reason: 'Pinned explicitly for this task',
    skill: { hash: expected.hash, source: expected.source },
  });
  expect(selected[0]!.promptText).toContain(marker);
  for (const foreign of Object.values(markers).filter((value) => value !== marker)) {
    expect(resolution.promptText).not.toContain(foreign);
  }
}

function resolveOrdinary(
  root: string,
  prompt: string,
  options: { pins?: string[]; preferred?: SkillSource } = {},
): SkillResolverResult {
  // Ordinary selection identity only. The actual live-preview admission
  // contract is exercised separately below without treating this as readiness.
  return resolveSkills(root, prompt, createTaskContract(prompt), {
    pins: options.pins,
    ...(options.preferred ? { collisionChoices: { [sharedName]: options.preferred } } : {}),
    contextBudget: 100_000,
  });
}

describe('ordinary scoped explicit skill selection receipts', () => {
  test('catalog, host pins and leading user pins select the current owned revision only', () => {
    const a = revision(alpha, sharedName, 'project');
    const b = revision(beta, sharedName, 'project');
    const p = revision(alpha, sharedName, 'personal');
    expect(new Set([a.hash, b.hash, p.hash]).size).toBe(3);
    expect(revision(beta, sharedName, 'personal').hash).toBe(p.hash);
    expect(revision(alpha, alphaOnlyName, 'project').instructions).toContain(markers.alphaOnly);
    expect(listSkills(beta).some((skill) => skill.name === alphaOnlyName)).toBe(false);

    for (const root of [alpha, beta]) {
      const entry = listSkillInvocationCatalog(root, { [sharedName]: 'project' }).find(
        (row) => row.name === sharedName,
      );
      expect(entry).toMatchObject({
        source: 'project',
        invocationMode: 'user-invoked',
        activation: [activation],
        collision: true,
      });
      expect(entry).not.toHaveProperty('instructions');
      expect(entry).not.toHaveProperty('hash');
    }
    expect(
      listSkillInvocationCatalog(alpha, { [sharedName]: 'personal' }).find(
        (row) => row.name === sharedName,
      ),
    ).toMatchObject({ source: 'personal', collision: true });

    for (const prompt of [
      `Review the ${activation}.`,
      `Review the note mentioning /skill ${sharedName}.`,
    ]) {
      const automatic = resolveOrdinary(alpha, prompt, { preferred: 'project' });
      expect(automatic.selected.some((row) => row.skill.name === sharedName)).toBe(false);
    }

    const ordinary = 'Summarize this supplied notebook.';
    const leading = `/skill ${sharedName} ${ordinary}`;
    assertPinned(
      resolveOrdinary(alpha, ordinary, { pins: [sharedName], preferred: 'project' }),
      a,
      markers.alpha,
    );
    assertPinned(resolveOrdinary(alpha, leading, { preferred: 'project' }), a, markers.alpha);
    assertPinned(resolveOrdinary(beta, leading, { preferred: 'project' }), b, markers.beta);
    assertPinned(resolveOrdinary(alpha, leading, { preferred: 'personal' }), p, markers.personal);

    const unresolved = resolveOrdinary(alpha, leading);
    expect(unresolved.blocked).toBe(true);
    expect(unresolved.collisions).toContainEqual({
      name: sharedName,
      personalHash: p.hash,
      projectHash: a.hash,
    });

    const missing = resolveOrdinary(beta, `/skill ${alphaOnlyName} ${ordinary}`);
    expect(missing.selected.some((row) => row.skill.name === alphaOnlyName)).toBe(false);
    expect(missing.promptText).not.toContain(markers.alphaOnly);
    expect(missing.hierarchyErrors).toContain(
      `Pinned skill ${alphaOnlyName} is unavailable or invalid`,
    );
    expect(missing.blocked).toBe(true);
  });

  test('a denied exact host-selected revision cannot fall back; another workspace and later resolution remain fresh', async () => {
    const a = revision(alpha, sharedName, 'project');
    const b = revision(beta, sharedName, 'project');
    const p = revision(alpha, sharedName, 'personal');
    const goal = 'Summarize this supplied notebook.';
    const refusal = 'Synthetic host refusal of the exact selected local revision';

    const resolveWithHost = (root: string, deniedHash?: string) => {
      const observed: Array<{ hash: string; source: SkillSource }> = [];
      const result = resolveSkills(root, goal, createTaskContract(goal), {
        pins: [sharedName],
        collisionChoices: { [sharedName]: 'project' },
        contextBudget: 100_000,
        previewAdmission: (skill) => {
          // Always preserve the actual current preview gate for every
          // revision. Only add a test-owned refusal, never a fake allowance.
          const actual = previewBlockReason(root, skill);
          if (skill.name === sharedName) {
            observed.push({ hash: skill.hash, source: skill.source });
            if (skill.hash === deniedHash) return actual ?? refusal;
          }
          return actual;
        },
      });
      return { result, observed };
    };

    const denied = resolveWithHost(alpha, a.hash);
    expect(denied.observed).toEqual([{ hash: a.hash, source: 'project' }]);
    expect(denied.result.selected.some((row) => row.skill.name === sharedName)).toBe(false);
    expect(denied.result.promptText).not.toContain(markers.alpha);
    expect(denied.result.promptText).not.toContain(markers.personal);
    expect(denied.result.hierarchyErrors).toContain(
      `Required or pinned preview skill unavailable: ${sharedName}: ${refusal}`,
    );
    expect(denied.result.blocked).toBe(true);

    const laterOther = resolveWithHost(beta, a.hash);
    expect(laterOther.observed).toEqual([{ hash: b.hash, source: 'project' }]);
    assertPinned(laterOther.result, b, markers.beta);
    const laterOwner = resolveWithHost(alpha);
    expect(laterOwner.observed).toEqual([{ hash: a.hash, source: 'project' }]);
    assertPinned(laterOwner.result, a, markers.alpha);
    // Other bundled readiness may differ by actual host; only the ordinary
    // local revision receipt is asserted, not a full-library readiness pass.

    // The real prompt compiler receives the host choice, enforces the actual
    // preview gate and records the exact current revision in its manifest.
    const compiled = compilePrompt({
      role: 'manager',
      provider: 'openai',
      workingDirectory: beta,
      taskContract: createTaskContract(goal),
      enforceSkillPreviewAdmission: true,
      skillSelection: { pins: [sharedName], collisionChoices: { [sharedName]: 'project' } },
    });
    expect(compiled.manifest.skills.filter((skill) => skill.name === sharedName)).toEqual([
      expect.objectContaining({
        hash: b.hash,
        source: 'project',
        reason: 'Pinned explicitly for this task',
      }),
    ]);
    expect(compiled.manifest.instructions).toEqual([]);
    expect(compiled.systemPrompt).toContain(markers.beta);
    expect(compiled.systemPrompt).not.toContain(markers.alpha);
    expect(compiled.systemPrompt).not.toContain(markers.personal);
    expect(compiled.systemPrompt).not.toContain(markers.alphaOnly);
    expect(compiled.systemPrompt).not.toContain(alphaOnlyName);
    expect(compiled.systemPrompt).not.toContain(parentInstructionMarker);

    // Actual read-only detail path checks the current project's own revision.
    // It must not silently choose a same-name source when no source is given.
    const detail = new LoadSkillDetailTool();
    const get = (root: string, name: string, source?: SkillSource) =>
      detail.run(
        { sessionId: 'synthetic-owned-invocation', workingDirectory: root, settingsRoot: root },
        {
          id: 'detail',
          name: detail.name,
          input: { name, ...(source ? { source } : {}) },
        },
      );
    const ambiguous = await get(alpha, sharedName);
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.output).toContain('Retry with source set explicitly.');
    for (const [root, expected, marker] of [
      [alpha, a, markers.alpha],
      [beta, b, markers.beta],
      [alpha, p, markers.personal],
    ] as const) {
      const loaded = await get(root, sharedName, expected.source);
      expect(loaded.isError).toBe(false);
      expect(loaded.output).toContain(`Revision: ${expected.hash}`);
      expect(loaded.output).toContain(marker);
      for (const foreign of Object.values(markers).filter((value) => value !== marker)) {
        expect(loaded.output).not.toContain(foreign);
      }
    }
    const foreign = await get(beta, alphaOnlyName, 'project');
    expect(foreign.isError).toBe(true);
    expect(foreign.output).not.toContain(markers.alphaOnly);
    expect(foreign.output).toContain(`No active local skill named ${alphaOnlyName}`);
  });
});
