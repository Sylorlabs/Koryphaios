import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  listSkillEvaluationRuns,
  recordSkillEvaluationRun,
  type SkillEvaluationRun,
} from '../skill-evaluations';

type ShardFile = { path: string; rows: number; bytes: number; sha256: string };

const run = (id: string, skill: string): SkillEvaluationRun => ({
  id,
  skill,
  revisionHash: 'hash',
  caseId: 'case',
  provider: 'p',
  model: 'm',
  harnessVersion: '1',
  role: 'worker',
  evaluator: 'deterministic',
  passed: true,
  integrityFailure: false,
  quality: 1,
  verification: 1,
  evidence: [],
  recordedAt: '2026-01-01T00:00:00.000Z',
});

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

test('unchanged manifest cannot preserve the intact prefix of a corrupted skill shard set', () => {
  const root = mkdtempSync(join(tmpdir(), 'kory-shard-source-'));
  try {
    const skillsDirectory = join(root, '.koryphaios', 'skills');
    mkdirSync(skillsDirectory, { recursive: true });
    const alphaFirst = run('alpha-first', 'alpha');
    const beta = run('beta-first', 'beta');
    const alphaSecond = run('alpha-second', 'alpha');
    writeFileSync(join(skillsDirectory, 'evaluations.json'), JSON.stringify([alphaFirst, beta]));
    // The actual writer migrates the two legacy rows, then appends a distinct alpha shard.
    recordSkillEvaluationRun(root, alphaSecond);

    const manifestPath = join(skillsDirectory, 'evaluations.index.json');
    const originalManifest = readFileSync(manifestPath);
    const manifest = JSON.parse(originalManifest.toString('utf8')) as {
      version: number;
      nextSequence: number;
      skills: Record<string, { skill: string; files: ShardFile[] }>;
    };
    expect(manifest.version).toBe(1);
    expect(manifest.nextSequence).toBe(4);
    const sets = Object.values(manifest.skills);
    expect(sets.map((set) => set.skill).sort()).toEqual(['alpha', 'beta']);
    const alpha = sets.find((set) => set.skill === 'alpha')!;
    const betaSet = sets.find((set) => set.skill === 'beta')!;
    expect(alpha.files).toHaveLength(2);
    expect(betaSet.files).toHaveLength(1);
    expect(new Set([...alpha.files, ...betaSet.files].map((file) => file.path)).size).toBe(3);

    function originalShard(file: ShardFile, sequence: number, expected: SkillEvaluationRun) {
      expect(file.path).toMatch(/^evaluation-shards\/[A-Za-z0-9_-]+\.json$/u);
      const bytes = readFileSync(join(skillsDirectory, file.path));
      expect(file.rows).toBe(1);
      expect(bytes.length).toBe(file.bytes);
      expect(digest(bytes)).toBe(file.sha256);
      expect(JSON.parse(bytes.toString('utf8'))).toEqual({
        version: 1,
        skill: expected.skill,
        entries: [{ sequence, run: expected }],
      });
      return bytes;
    }
    const firstBytes = originalShard(alpha.files[0]!, 1, alphaFirst);
    const secondBytes = originalShard(alpha.files[1]!, 3, alphaSecond);
    const betaBytes = originalShard(betaSet.files[0]!, 2, beta);

    // The original reader actually recognizes both alpha shards and beta before corruption.
    expect(listSkillEvaluationRuns(root)).toEqual([alphaFirst, beta, alphaSecond]);
    expect(listSkillEvaluationRuns(root, 'alpha')).toEqual([alphaFirst, alphaSecond]);

    // Change only the second alpha shard, preserving its byte length and valid JSON.
    // The real manifest (including the expected digest) is never rewritten.
    const secondText = secondBytes.toString('utf8');
    expect(Buffer.from(secondText, 'utf8').equals(secondBytes)).toBe(true);
    expect(secondText.split(alphaSecond.id)).toHaveLength(2);
    const replacementId = 'alpha-forged';
    const corrupted = Buffer.from(secondText.replace(alphaSecond.id, replacementId), 'utf8');
    expect(corrupted.length).toBe(alpha.files[1]!.bytes);
    expect(digest(corrupted)).not.toBe(alpha.files[1]!.sha256);
    expect(JSON.parse(corrupted.toString('utf8'))).toEqual({
      version: 1,
      skill: 'alpha',
      entries: [{ sequence: 3, run: { ...alphaSecond, id: replacementId } }],
    });
    const firstPath = join(skillsDirectory, alpha.files[0]!.path);
    const secondPath = join(skillsDirectory, alpha.files[1]!.path);
    const betaPath = join(skillsDirectory, betaSet.files[0]!.path);
    writeFileSync(secondPath, corrupted);
    expect(readFileSync(secondPath).equals(corrupted)).toBe(true);
    expect(readFileSync(manifestPath).equals(originalManifest)).toBe(true);
    expect(readFileSync(firstPath).equals(firstBytes)).toBe(true);
    expect(readFileSync(betaPath).equals(betaBytes)).toBe(true);

    // The original reader discards the ENTIRE alpha set, including the intact first shard.
    expect(listSkillEvaluationRuns(root)).toEqual([beta]);
    expect(listSkillEvaluationRuns(root, 'alpha')).toEqual([]);
    expect(listSkillEvaluationRuns(root, 'beta')).toEqual([beta]);
    expect(readFileSync(manifestPath).equals(originalManifest)).toBe(true);
    expect(readFileSync(secondPath).equals(corrupted)).toBe(true);
    expect(readFileSync(firstPath).equals(firstBytes)).toBe(true);
    expect(readFileSync(betaPath).equals(betaBytes)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
