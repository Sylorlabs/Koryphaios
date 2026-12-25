import { expect, test } from 'bun:test';
import {
  BUILTIN_SKILL_EVAL_MATERIALIZERS,
  BUILTIN_SKILL_EVAL_SCORERS,
} from '../../eval/skills/skill-eval-fixtures';
import {
  GPU_COMPUTE_MATERIALIZERS,
  GPU_COMPUTE_SCENARIOS,
  GPU_COMPUTE_SCORERS,
} from '../../eval/skills/skill-eval-gpu-compute-runtime';

test('gpu-compute scenarios use Metal evaluators ahead of external gates', () => {
  const { reduction, pipeline } = GPU_COMPUTE_SCENARIOS;
  const materializersFor = (id: string) =>
    BUILTIN_SKILL_EVAL_MATERIALIZERS.filter((item) => item.matches({ id } as never));
  const scorersFor = (id: string) =>
    BUILTIN_SKILL_EVAL_SCORERS.filter((item) => item.scenarioIds.includes(id));

  expect(GPU_COMPUTE_MATERIALIZERS.map((item) => item.id)).toEqual([
    'gpu-compute/metal-reduction-v5@1',
    'gpu-compute/metal-pipeline-v5@1',
  ]);
  expect(GPU_COMPUTE_SCORERS.map((item) => item.id)).toEqual([
    'gpu-compute/metal-reduction-scorer-v5@1',
    'gpu-compute/metal-pipeline-scorer-v5@1',
  ]);
  expect(materializersFor(reduction)[0]?.id).toBe(GPU_COMPUTE_MATERIALIZERS[0]?.id);
  expect(scorersFor(reduction)[0]?.id).toBe(GPU_COMPUTE_SCORERS[0]?.id);
  expect(materializersFor(pipeline)[0]?.id).toBe(GPU_COMPUTE_MATERIALIZERS[1]?.id);
  expect(scorersFor(pipeline)[0]?.id).toBe(GPU_COMPUTE_SCORERS[1]?.id);
  // External-environment entries still exist behind them (first-wins dispatch).
  expect(materializersFor(reduction).length).toBeGreaterThan(1);
  expect(materializersFor(pipeline).length).toBeGreaterThan(1);
  for (const id of [reduction, pipeline]) {
    expect(materializersFor(id)[0]?.realRuntime).toBe(true);
    expect(materializersFor(id)[0]?.id).not.toContain('external-environment-gate');
    expect(scorersFor(id)[0]?.id).not.toContain('external-environment-gate-scorer');
  }
});
