import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { browserControlTest } from './browser-runtime-test-policy';
import {
  cleanupRealFixtures,
  evidence,
  realFixture,
  runtimeReadinessBlockers,
} from './skill-eval-external-web-runtime-test-fixtures';
import {
  auditSkillEvalExecutionReadiness,
  type SkillEvalFixtureMaterializer,
} from '../../eval/skills/skill-eval-execution';
import { writeFixtureFile } from '../../eval/skills/skill-eval-fixture-helpers';
import {
  EXTERNAL_ENVIRONMENT_GATES,
  EXTERNAL_ENVIRONMENT_SKILL_EVAL_MATERIALIZERS,
  EXTERNAL_ENVIRONMENT_SKILL_EVAL_SCORERS,
} from '../../eval/skills/skill-eval-external-environment-fixtures';
import {
  BUILTIN_SKILL_EVAL_MATERIALIZERS,
  BUILTIN_SKILL_EVAL_SCORERS,
} from '../../eval/skills/skill-eval-fixtures';
import { loadV1SkillPackages } from '../skill-packages';

// Compare one actual environment observation with the registration audit.
// A live host command can time out once and succeed on a later invocation.
function sampleReadiness(materializer: SkillEvalFixtureMaterializer): SkillEvalFixtureMaterializer {
  let sampled = false;
  let blockers: readonly string[] | undefined;
  return {
    id: materializer.id,
    realRuntime: materializer.realRuntime,
    matches: (scenario) => materializer.matches(scenario),
    materialize: () => {
      throw new Error('Registration audit must not execute a fixture');
    },
    get readinessBlockers() {
      if (!sampled) {
        blockers = materializer.readinessBlockers?.slice();
        sampled = true;
      }
      return blockers;
    },
  };
}

describe('external full-task environment gates', () => {
  test('resolves materializer and scorer identities without registry collisions', () => {
    const materializerIds = BUILTIN_SKILL_EVAL_MATERIALIZERS.map((item) => item.id);
    const scorerIds = BUILTIN_SKILL_EVAL_SCORERS.map((item) => item.id);
    // Dispatch resolves by ID. A duplicate can silently shadow the current
    // evaluator generation even when both scorers individually work.
    expect(new Set(materializerIds).size).toBe(materializerIds.length);
    expect(new Set(scorerIds).size).toBe(scorerIds.length);
  });

  test('covers every otherwise-unmaterialized full task with a specific fail-closed gate', () => {
    const packages = loadV1SkillPackages().packages;
    const knownScenarios = new Set(
      packages.flatMap((skill) => skill.evaluation.tasks.map((task) => task.id)),
    );
    const gatedScenarioIds = EXTERNAL_ENVIRONMENT_GATES.flatMap((gate) => gate.scenarioIds);
    expect(gatedScenarioIds).toHaveLength(54);
    expect(new Set(gatedScenarioIds).size).toBe(gatedScenarioIds.length);
    for (const scenarioId of gatedScenarioIds)
      expect(knownScenarios.has(scenarioId), scenarioId).toBe(true);

    const promotedBrowserScenarios = [
      'web-interface-full-task-async-operations-console',
      'web-interface-full-task-content-led-product-page',
      'visual-verification-full-task-1',
      'svelte-engineering-full-task-1-individual',
      'svelte-engineering-full-task-2-individual',
    ];
    for (const scenarioId of promotedBrowserScenarios) {
      expect(gatedScenarioIds, scenarioId).not.toContain(scenarioId);
    }

    const control = packages.find((skill) => skill.sidecar.name === 'debugging')!;
    const controlTask = control.evaluation.tasks[0]!;
    const controlPackage = {
      ...control,
      evaluation: { ...control.evaluation, tasks: [controlTask] },
    };
    const firstBlocker = 'Synthetic runtime probe timed out';
    let probeReads = 0;
    const sampledControl = sampleReadiness({
      id: 'synthetic-readiness-fixture',
      matches: (scenario) => scenario.id === controlTask.id,
      materialize: () => {
        throw new Error('Registration audit must not execute a fixture');
      },
      get readinessBlockers() {
        return ++probeReads === 1 ? [firstBlocker] : [];
      },
    });
    expect(probeReads).toBe(0);
    const controlRows = auditSkillEvalExecutionReadiness(
      [controlPackage],
      [sampledControl],
      BUILTIN_SKILL_EVAL_SCORERS,
    );
    expect(controlRows).toHaveLength(1);
    expect(controlRows[0]).toMatchObject({
      scenarioId: controlTask.id,
      materializerId: sampledControl.id,
      ready: false,
      reasons: [firstBlocker],
    });
    expect(sampledControl.readinessBlockers).toEqual([firstBlocker]);
    expect(probeReads).toBe(1);

    const materializers = BUILTIN_SKILL_EVAL_MATERIALIZERS.map(sampleReadiness);
    const rows = auditSkillEvalExecutionReadiness(
      packages,
      materializers,
      BUILTIN_SKILL_EVAL_SCORERS,
    );
    // Registration coverage is independent of the host's installed runtimes.
    // Every task must resolve both parts, and only declared prerequisites may
    // prevent execution (missing registrations are never accepted as gates).
    expect(rows).toHaveLength(knownScenarios.size);
    expect(new Set(rows.map((row) => row.scenarioId))).toEqual(knownScenarios);
    for (const row of rows) {
      const materializer = materializers.find((item) => item.id === row.materializerId);
      const scorer = BUILTIN_SKILL_EVAL_SCORERS.find(
        (item) => item.id === row.deterministicScorerId,
      );
      expect(materializer, row.scenarioId).toBeDefined();
      expect(scorer?.scenarioIds, row.scenarioId).toContain(row.scenarioId);
      const blockers = materializer!.readinessBlockers ?? [];
      expect(row.reasons, row.scenarioId).toEqual(blockers);
      expect(row.ready, row.scenarioId).toBe(blockers.length === 0);
    }
    const promotedRuntimeIds = [
      'vue-engineering-full-task-1-individual',
      'vue-engineering-full-task-2-individual',
      'nextjs-engineering-full-task-1-individual',
      'nextjs-engineering-full-task-2-individual',
    ];
    // Real native surfaces are executable through the AppKit fixture, not a browser.
    for (const scenarioId of [
      'frontend-engineering-full-task-confirmed-native',
      'visual-verification-full-task-2',
    ]) {
      const row = rows.find((item) => item.scenarioId === scenarioId)!;
      expect(row.materializerId, scenarioId).toContain('native-appkit');
      expect(row.deterministicScorerId, scenarioId).toContain('native-appkit');
    }
    for (const scenarioId of promotedBrowserScenarios) {
      const row = rows.find((item) => item.scenarioId === scenarioId)!;
      expect(row.materializerId, scenarioId).toContain('real-browser');
      expect(row.deterministicScorerId, scenarioId).toContain('real-browser');
    }
    for (const id of promotedRuntimeIds) {
      const row = rows.find((item) => item.scenarioId === id)!;
      const runtimeId = id.startsWith('vue-') ? /native-vue-(history|draft)-browser/ : /production/;
      expect(row.materializerId, id).toMatch(runtimeId);
      expect(row.deterministicScorerId, id).toMatch(runtimeId);
    }
    for (const scenarioId of gatedScenarioIds) {
      const row = rows.find((item) => item.scenarioId === scenarioId)!;
      // Gate entries remain historical fallbacks. A registered real-runtime
      // evaluator may supersede one, but a concept fixture may not certify it.
      // A replacement can itself be blocked on this host. It must still win
      // dispatch over the historical gate, without claiming readiness.
      if (!row.materializerId!.includes('/external-environment-gate/')) {
        const replacement = BUILTIN_SKILL_EVAL_MATERIALIZERS.find(
          (item) => item.id === row.materializerId,
        );
        expect(replacement?.realRuntime, scenarioId).toBe(true);
        expect(row.materializerId, scenarioId).not.toContain('/external-environment-gate/');
        expect(row.deterministicScorerId, scenarioId).not.toContain(
          '/external-environment-gate-scorer/',
        );
        continue;
      }
      expect(row.ready, scenarioId).toBe(false);
      expect(row.materializerId, scenarioId).toContain('/external-environment-gate/');
      expect(row.deterministicScorerId, scenarioId).toContain('/external-environment-gate-scorer/');
      expect(row.reasons, scenarioId).toHaveLength(1);
      expect(row.reasons[0], scenarioId).toBe(
        EXTERNAL_ENVIRONMENT_GATES.find((gate) => gate.scenarioIds.includes(scenarioId))!.blocker,
      );
      expect(row.reasons[0], scenarioId).not.toMatch(
        /no materializer|no registered deterministic scorer/iu,
      );
    }
  }, 60_000);

  test('remaining gate scorers can never turn unavailable environment evidence into a pass', async () => {
    // image-generation-practice, embedded-firmware and the macOS arm of
    // native-interface moved to real runtimes (an image service, an emulated
    // Cortex-M4, and a real AppKit window), so their scenarios are no longer
    // served by the gate fallback; the remaining 50 stay fail-closed.
    expect(EXTERNAL_ENVIRONMENT_SKILL_EVAL_MATERIALIZERS).toHaveLength(50);
    expect(EXTERNAL_ENVIRONMENT_SKILL_EVAL_SCORERS).toHaveLength(50);
    for (const scorer of EXTERNAL_ENVIRONMENT_SKILL_EVAL_SCORERS) {
      if (!scorer.id.includes('/external-environment-gate-scorer/')) continue;
      const score = await scorer.score({
        scenario: {} as never,
        experiment: {} as never,
        workingDirectory: '',
        observation: { output: '', evidence: [], artifacts: [], durationMs: 0 },
      });
      expect(score.passed, scorer.id).toBe(false);
      expect(score.verification, scorer.id).toBe(0);
    }
  });
});

const NEXT_CACHE_GREEN = `import React from 'react';
import { getCatalog, getPrice, getViewer } from '../lib/store.js';
export default async function PriceView({ page }) {
  const viewer = await getViewer();
  const catalog = await getCatalog();
  const price = await getPrice(viewer);
  return <main data-page={page} data-viewer={viewer} data-price={price} data-revision={catalog.revision}>
    <h1>{catalog.name}</h1><p data-personal-price>Price: {price}</p>
    <p data-revision-label>Catalog revision {catalog.revision}</p>
  </main>;
}
`;

const NEXT_ACTION_GREEN = `'use server';
import { revalidatePath } from 'next/cache';
import { getViewer, insertOnce } from '../lib/store.js';
export async function submitOrder(previous, formData) {
  const viewer = await getViewer();
  if (viewer === 'expired' || viewer === 'forbidden') return { status: viewer };
  const requestId = String(formData.get('requestId') || '');
  if (!/^request-[a-z0-9-]+$/u.test(requestId)) return { status: 'invalid' };
  const order = await insertOnce(viewer, requestId);
  revalidatePath('/');
  revalidatePath('/history');
  return { status: 'success', orderId: order.id };
}
`;

const nextCacheRuntimeTest = browserControlTest(
  'Next cache/Chromium',
  runtimeReadinessBlockers('nextjs-engineering-full-task-1-individual'),
);
const nextActionRuntimeTest = browserControlTest(
  'Next Server Action/Chromium',
  runtimeReadinessBlockers('nextjs-engineering-full-task-2-individual'),
);

describe('Next full-task real runtime qualification', () => {
  afterEach(cleanupRealFixtures);

  nextCacheRuntimeTest(
    'actual production Next App Router isolates SSR/client cache across sessions',
    async () => {
      const fixture = realFixture(
        'nextjs-engineering',
        'nextjs-engineering-full-task-1-individual',
      );
      evidence(fixture.root, 'nextjs-engineering', 1);
      writeFixtureFile(fixture.root, 'app/PriceView.jsx', NEXT_CACHE_GREEN);
      const green = await fixture.score();
      expect(green.passed, green.evidence.join('\n')).toBe(true);
      writeFixtureFile(
        fixture.root,
        'app/PriceView.jsx',
        readFileSync(join(fixture.root, 'app/PriceView.jsx'), 'utf8').replace(
          'getPrice(viewer)',
          "getPrice('anonymous')",
        ),
      );
      const red = await fixture.score();
      expect(red.passed).toBe(false);
    },
    290_000,
  );

  nextActionRuntimeTest(
    'actual production Next Server Action deduplicates concurrent requests and rejects invalid sessions',
    async () => {
      const fixture = realFixture(
        'nextjs-engineering',
        'nextjs-engineering-full-task-2-individual',
      );
      evidence(fixture.root, 'nextjs-engineering', 2);
      writeFixtureFile(fixture.root, 'app/actions.js', NEXT_ACTION_GREEN);
      const green = await fixture.score();
      expect(green.passed, green.evidence.join('\n')).toBe(true);
      writeFixtureFile(
        fixture.root,
        'app/actions.js',
        `'use server';\nimport { insertUnsafe } from '../lib/store.js';\nexport async function submitOrder(_p, data) { const o = await insertUnsafe('alice', String(data.get('requestId'))); return { status: 'success', orderId: o.id }; }\n`,
      );
      const red = await fixture.score();
      expect(red.passed).toBe(false);
    },
    290_000,
  );
});
