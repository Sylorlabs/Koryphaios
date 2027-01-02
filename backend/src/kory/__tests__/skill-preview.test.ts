import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { listSkills, resolveSkills } from '../skills';
import { createTaskContract, compilePrompt } from '../prompts';
import { previewAssessmentFor, previewBlockReason } from '../skill-preview';
import { recordSkillEvaluationRun } from '../skill-evaluations';
import { LoadSkillDetailTool } from '../../tools/skills';
import { buildSkillHealthRecord } from '../skill-health';
const root = mkdtempSync(join(tmpdir(), 'preview-eligibility-'));
const home = mkdtempSync(join(tmpdir(), 'preview-skill-home-'));
const previous = process.env.KORYPHAIOS_SKILLS_HOME;
process.env.KORYPHAIOS_SKILLS_HOME = home;
afterAll(() => {
  if (previous === undefined) delete process.env.KORYPHAIOS_SKILLS_HOME;
  else process.env.KORYPHAIOS_SKILLS_HOME = previous;
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});
test('current blocked integrity evidence blocks automatic prompt and agent detail; prior hash is only disclosed', async () => {
  const active = listSkills(root).find((x) => x.name === 'frontend-engineering')!;
  const run = (id: string, hash: string, integrityFailure: boolean) =>
    recordSkillEvaluationRun(root, {
      id,
      skill: active.name,
      revisionHash: hash,
      caseId: 'positive-1',
      provider: 'fixture',
      model: 'test',
      harnessVersion: 'fixture',
      role: 'worker',
      evaluator: 'deterministic',
      passed: !integrityFailure,
      quality: integrityFailure ? 0 : 1,
      verification: integrityFailure ? 0 : 1,
      integrityFailure,
      evidence: ['fixture'],
      recordedAt: new Date().toISOString(),
    });
  run('historical', 'old-shipping-hash', false);
  const first = previewAssessmentFor(root, active)!;
  expect(first.qualification).toBe('unmeasured');
  // This integrity test concerns one revision. The full-library health tests
  // separately cover the complete inventory and snapshot coalescing.
  const initial = buildSkillHealthRecord(root, active);
  expect(initial?.preview).toMatchObject({
    qualification: 'unmeasured',
    priorRevisionRuns: 1,
    priorRevisionFailures: 0,
  });
  expect(buildSkillHealthRecord(root, { ...active, hash: 'old-shipping-hash' })).toBeUndefined();
  run('current-integrity', active.hash, true);
  const assessment = previewAssessmentFor(root, active)!;
  expect(assessment.qualification).toBe('blocked');
  expect(assessment.automaticAllowed).toBe(false);
  expect(previewBlockReason(root, active)).toBeTruthy();
  expect(buildSkillHealthRecord(root, active)?.preview).toMatchObject({
    status: 'blocked',
    qualification: 'blocked',
    automaticAllowed: false,
    priorRevisionRuns: 1,
    priorRevisionFailures: 0,
  });
  const goal = 'Build frontend component';
  const resolution = resolveSkills(root, goal, createTaskContract(goal), {
    pins: [active.name],
    previewAdmission: (skill) => previewBlockReason(root, skill),
  });
  expect(resolution.selected.some((x) => x.skill.name === active.name)).toBe(false);
  expect(resolution.blocked).toBe(true);
  const compiled = compilePrompt({
    role: 'manager',
    provider: 'openai',
    workingDirectory: root,
    taskContract: createTaskContract(goal),
    enforceSkillPreviewAdmission: true,
    skillSelection: { pins: [active.name] },
  });
  expect(compiled.manifest.skills.some((skill) => skill.name === active.name)).toBe(false);
  expect(compiled.warnings?.join(' ')).toContain('Required or pinned preview skill unavailable');
  const tool = new LoadSkillDetailTool();
  const blocked = await tool.run(
    { sessionId: 'preview', workingDirectory: root },
    { id: 'x', name: tool.name, input: { name: active.name } },
  );
  expect(blocked.isError).toBe(true);
  expect(blocked.output).toContain('V0.5 Preview blocked');
  const corrupt = join(root, 'corrupt-project');
  mkdirSync(join(corrupt, '.koryphaios', 'skills'), { recursive: true });
  writeFileSync(
    join(corrupt, '.koryphaios', 'skills', 'evaluations.index.json'),
    '{not valid JSON',
  );
  expect(previewAssessmentFor(corrupt, active)).toMatchObject({
    status: 'blocked',
    automaticAllowed: false,
  });
}, 30_000);
