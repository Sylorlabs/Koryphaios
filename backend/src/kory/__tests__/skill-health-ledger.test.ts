import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  listSkillEvaluationRuns,
  loadSkillEvaluationSnapshot,
  recordSkillEvaluationRun,
  useSkillEvaluationSnapshot,
  withSkillEvaluationSnapshot,
} from '../skill-evaluations';
import { buildSkillHealthSnapshot } from '../skill-health';
import { BUNDLED_SKILL_DEFINITIONS } from '../skills';

let root: string;
const run = (id: string, skill: string) => ({
  id,
  skill,
  revisionHash: 'hash',
  caseId: 'case',
  provider: 'p',
  model: 'm',
  harnessVersion: '1',
  role: 'worker' as const,
  evaluator: 'deterministic' as const,
  passed: true,
  integrityFailure: false,
  quality: 1,
  verification: 1,
  evidence: [],
  recordedAt: '2026-01-01T00:00:00.000Z',
});
const write = (runs: unknown[]) =>
  writeFileSync(join(root, '.koryphaios', 'skills', 'evaluations.json'), JSON.stringify(runs));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kory-ledger-'));
  mkdirSync(join(root, '.koryphaios', 'skills'), { recursive: true });
  write([run('1', 'alpha'), run('2', 'beta')]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('skill evaluation snapshot', () => {
  test('reads the file once for all work inside it, then sees later writes again', () => {
    withSkillEvaluationSnapshot(root, () => {
      write([]);
      expect(listSkillEvaluationRuns(root).map((r) => r.id)).toEqual(['1', '2']);
      expect(listSkillEvaluationRuns(root, 'beta').map((r) => r.id)).toEqual(['2']);
      expect(listSkillEvaluationRuns(root, 'missing')).toEqual([]);
    });
    expect(listSkillEvaluationRuns(root)).toEqual([]);
  });

  test('hands out copies, and restores after a failure', () => {
    const snapshot = loadSkillEvaluationSnapshot(root);
    useSkillEvaluationSnapshot(snapshot, () => listSkillEvaluationRuns(root).splice(0));
    expect(snapshot.all).toHaveLength(2);
    expect(() =>
      useSkillEvaluationSnapshot(snapshot, () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
    write([]);
    expect(listSkillEvaluationRuns(root)).toEqual([]);
  });

  test('migrates a monolithic ledger into verified shards on the first write', () => {
    const skillsDirectory = join(root, '.koryphaios', 'skills');
    recordSkillEvaluationRun(root, run('3', 'alpha'));

    expect(listSkillEvaluationRuns(root).map((entry) => entry.id)).toEqual(['1', '2', '3']);
    expect(listSkillEvaluationRuns(root, 'alpha').map((entry) => entry.id)).toEqual(['1', '3']);
    expect(existsSync(join(skillsDirectory, 'evaluations.json'))).toBe(false);
    expect(existsSync(join(skillsDirectory, 'evaluations.index.json'))).toBe(true);
    expect(
      readdirSync(skillsDirectory).some((name) =>
        name.startsWith('evaluations.json.pre-shard-backup'),
      ),
    ).toBe(true);
    expect(readdirSync(join(skillsDirectory, 'evaluation-shards')).length).toBeGreaterThan(0);
  });

  test('omits a skill whose shard set fails integrity verification', () => {
    const skillsDirectory = join(root, '.koryphaios', 'skills');
    recordSkillEvaluationRun(root, run('3', 'alpha'));
    const manifest = JSON.parse(
      readFileSync(join(skillsDirectory, 'evaluations.index.json'), 'utf8'),
    ) as {
      skills: Record<string, { skill: string; files: Array<{ path: string }> }>;
    };
    const alpha = Object.values(manifest.skills).find((shard) => shard.skill === 'alpha')!;
    writeFileSync(join(skillsDirectory, alpha.files[0]!.path), 'corrupt');

    expect(listSkillEvaluationRuns(root, 'alpha')).toEqual([]);
    expect(listSkillEvaluationRuns(root, 'beta').map((entry) => entry.id)).toEqual(['2']);
    expect(listSkillEvaluationRuns(root).map((entry) => entry.id)).toEqual(['2']);
  });

  test('shares one health build between callers that overlap', async () => {
    const first = buildSkillHealthSnapshot(root);
    const second = buildSkillHealthSnapshot(root);
    expect(second).toBe(first);
    const [firstValue, secondValue] = await Promise.all([first, second]);
    expect(secondValue).toBe(firstValue);
    const names = new Set(
      firstValue.records.filter((row) => row.state === 'active').map((row) => row.name),
    );
    expect(BUNDLED_SKILL_DEFINITIONS.every((definition) => names.has(definition.name))).toBe(true);
    const third = buildSkillHealthSnapshot(root);
    expect(third).not.toBe(first);
    await third;
  });
});
