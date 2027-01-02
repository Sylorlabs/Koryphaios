import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EXTERNAL_ENVIRONMENT_SKILL_EVAL_MATERIALIZERS,
  EXTERNAL_ENVIRONMENT_SKILL_EVAL_SCORERS,
} from '../../eval/skills/skill-eval-external-environment-fixtures';
import { writeFixtureFile } from '../../eval/skills/skill-eval-fixture-helpers';
import { buildSkillEvalSuiteV3 } from '../../eval/skills/skill-eval-harness';
import { NEXTJS_RUNTIME_EVAL_CONSTANTS } from '../../eval/skills/skill-eval-nextjs-runtime-fixtures';
import { VUE_BROWSER_EVAL_CONSTANTS } from '../../eval/skills/skill-eval-vue-browser-fixtures';
import { loadV1SkillPackages } from '../skill-packages';

const tmpRoots: string[] = [];

export function cleanupRealFixtures(): void {
  for (const root of tmpRoots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export function runtimeReadinessBlockers(scenarioId: string): readonly string[] {
  const materializer = EXTERNAL_ENVIRONMENT_SKILL_EVAL_MATERIALIZERS.find((item) =>
    item.matches({ id: scenarioId } as never),
  );
  if (!materializer)
    throw new Error(`Real runtime materializer is not registered for ${scenarioId}`);
  return materializer.readinessBlockers ?? [];
}

export function realFixture(skill: string, scenarioId: string) {
  const pkg = loadV1SkillPackages().packages.find((candidate) => candidate.sidecar.name === skill)!;
  const scenario = buildSkillEvalSuiteV3(pkg).scenarios.find(
    (candidate) => candidate.id === scenarioId,
  )!;
  const materializer = EXTERNAL_ENVIRONMENT_SKILL_EVAL_MATERIALIZERS.find((item) =>
    item.matches(scenario),
  )!;
  const scorer = EXTERNAL_ENVIRONMENT_SKILL_EVAL_SCORERS.find((item) =>
    item.scenarioIds.includes(scenarioId),
  )!;
  const root = mkdtempSync(join(tmpdir(), 'kory-vue-next-eval-test-'));
  tmpRoots.push(root);
  materializer.materialize(root, scenario);
  const score = () =>
    scorer.score({
      scenario,
      experiment: {} as never,
      workingDirectory: root,
      observation: { output: '', evidence: [], artifacts: [], durationMs: 0 },
    });
  return { root, materializer, scorer, score };
}

export function evidence(
  root: string,
  skill: 'vue-engineering' | 'nextjs-engineering',
  number: 1 | 2,
) {
  const isVue = skill === 'vue-engineering';
  writeFixtureFile(
    root,
    'verification/result.json',
    JSON.stringify({
      status: 'verified',
      ...(isVue
        ? {
            vueVersion: VUE_BROWSER_EVAL_CONSTANTS.version,
            broaderSkill: 'frontend-engineering',
            nearNeighbor: number === 1 ? 'angular-engineering' : 'react-engineering',
          }
        : {
            nextVersion: NEXTJS_RUNTIME_EVAL_CONSTANTS.nextVersion,
            router: 'app',
            deployment: 'production',
            broaderSkill: 'web-interface',
            nearNeighbor: number === 1 ? 'android-compose' : 'angular-engineering',
          }),
      recovery:
        'Verified a real runtime recovery after delayed data, navigation, authentication or reset.',
    }),
  );
}
