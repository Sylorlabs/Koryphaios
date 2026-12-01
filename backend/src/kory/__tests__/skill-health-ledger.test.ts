import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  listSkillEvaluationRuns,
  loadSkillEvaluationSnapshot,
  useSkillEvaluationSnapshot,
  withSkillEvaluationSnapshot,
} from '../skill-evaluations';
import { buildSkillHealthSnapshot } from '../skill-health';

let root: string;
const run = (id: string, skill: string) => ({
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

  test('shares one health build between callers that overlap', async () => {
    const first = buildSkillHealthSnapshot(root);
    const second = buildSkillHealthSnapshot(root);
    expect(second).toBe(first);
    await first;
    const third = buildSkillHealthSnapshot(root);
    expect(third).not.toBe(first);
    await third;
  });
});
