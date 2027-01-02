import { createRequire } from 'node:module';
import { sep } from 'node:path';
import { skillEvaluationV1ContractHash } from './skill-eval-contract-hash';
import { EMBEDDED_CURRENT_V1_SKILL_EVALUATION_CONTRACTS } from './skill-eval-embedded-contracts';
import { currentEmbeddedV1SkillEvaluationContracts } from './skill-eval-embedded-contract-validation';
import type { SkillEvalScenarioV3 } from './skill-eval-harness';
import type { V1CompiledSkillPackage } from '../../kory/skill-packages';
import type { HealthReadinessObservationScope } from './skill-eval-health-readiness-observation';
import type { SkillHealthPhaseObservation } from '../../kory/skill-health-phase-observation';

export interface CurrentV1SkillEvaluationContract {
  evaluationContractVersion: number;
  evaluationContractHash: string;
  materializerIds: readonly string[];
  scorerIds: readonly string[];
  /**
   * Readiness blockers declared by the materializers that would run this scenario.
   * A materializer that declares one cannot execute here, which is a property of
   * the evaluator environment rather than of the candidate. Absent when nothing is
   * declared, and absent on the embedded fallback metadata, which predates them.
   */
  readinessBlockers?: readonly string[];
}

/** Resolve real registered identities only after the ledger/fixture modules have initialized. */
export function currentV1SkillEvaluationContracts(
  skillPackage: V1CompiledSkillPackage,
  contractVersion: number,
  healthReadinessScope?: HealthReadinessObservationScope,
  healthPhaseObservation?: SkillHealthPhaseObservation,
): ReadonlyMap<string, CurrentV1SkillEvaluationContract> {
  const contracts = new Map<string, CurrentV1SkillEvaluationContract>();
  // Fixtures include optional browser/native runtimes. Resolve only at the gate.
  // A genuinely absent registry can use the real build's lightweight identities;
  // an existing source registry that fails initialization must stay fail-closed.
  const requireRegistry = createRequire(import.meta.url);
  // Keep the specifier opaque to Bun's static dependency scanner. In a
  // production bundle the source registry is absent, so resolution fails and
  // the generated metadata below is used; in source/test bundles an adjacent
  // registry can still be discovered and must remain authoritative.
  const registrySpecifier = `.${sep}skill-eval-fixtures`;
  let registryPath: string;
  try {
    registryPath = requireRegistry.resolve(registrySpecifier);
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'MODULE_NOT_FOUND'
    ) {
      return currentEmbeddedV1SkillEvaluationContracts(
        skillPackage,
        contractVersion,
        EMBEDDED_CURRENT_V1_SKILL_EVALUATION_CONTRACTS,
      );
    }
    return contracts;
  }
  let registry: typeof import('./skill-eval-fixtures');
  try {
    registry = requireRegistry(registryPath);
  } catch {
    return contracts;
  }
  const registryEntries = Object.entries(registry as Record<string, unknown>);
  const materializers = registryEntries.find(
    ([key]) => key.startsWith('BUILTIN_SKILL_EVAL_') && key.endsWith('MATERIALIZERS'),
  )?.[1];
  const scorers = registryEntries.find(
    ([key]) => key.startsWith('BUILTIN_SKILL_EVAL_') && key.endsWith('SCORERS'),
  )?.[1];
  if (!Array.isArray(materializers) || !Array.isArray(scorers)) return contracts;
  const materializerRegistry = materializers as Array<{
    id: string;
    matches: (scenario: SkillEvalScenarioV3) => boolean;
    readinessBlockers?: readonly string[] | (() => readonly string[] | undefined);
    healthReadinessProbe?: () => readonly string[];
  }>;
  const scorerRegistry = scorers as Array<{
    id: string;
    scenarioIds: readonly string[];
  }>;
  for (const task of skillPackage.evaluation.tasks) {
    const scenario: SkillEvalScenarioV3 = {
      ...task,
      skill: skillPackage.sidecar.name,
      category: 'full-task',
      expectedSelection: true,
      expectedSkills: [],
      forbiddenSkills: [],
      heldOut: true,
      adjacentSkills: [],
      tags: ['held-out', 'full-task'],
    };
    const matched = materializerRegistry.filter((item) => item.matches(scenario));
    const materializerIds = matched.map((item) => item.id).sort();
    // The evaluator dispatches the first matching materializer and does
    // not fall through to a shadow fixture on readiness failure. Resolve
    // only that materializer's blockers; historical match identities remain
    // in the contract hash so legitimate existing observations stay bound.
    const selected = matched[0];
    // A dynamic readiness getter can probe a host runtime. Read it once so
    // the same contract uses one observation instead of re-running the probe.
    const readinessStartedAt =
      healthReadinessScope && healthPhaseObservation
        ? healthPhaseObservation.begin('readiness')
        : undefined;
    let declared: readonly string[] | undefined;
    try {
      const healthProbe =
        healthReadinessScope && selected && Object.hasOwn(selected, 'healthReadinessProbe')
          ? selected.healthReadinessProbe
          : undefined;
      if (healthReadinessScope && typeof healthProbe === 'function') {
        declared = healthReadinessScope.observe(healthProbe);
      } else {
        const readiness = selected?.readinessBlockers;
        declared = typeof readiness === 'function' ? readiness.call(selected) : readiness;
      }
    } finally {
      if (readinessStartedAt !== undefined)
        healthPhaseObservation?.finish('readiness', readinessStartedAt);
    }
    const readinessBlockers = [
      ...new Set(
        (declared ?? []).filter(
          (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0,
        ),
      ),
    ].sort();
    const scorerIds = scorerRegistry
      .filter((item) => item.scenarioIds.includes(task.id))
      .map((item) => item.id)
      .sort();
    if (!materializerIds.length || !scorerIds.length) continue;
    contracts.set(task.id, {
      evaluationContractVersion: contractVersion,
      evaluationContractHash: skillEvaluationV1ContractHash({
        contractVersion,
        skill: skillPackage.sidecar.name,
        packageVersion: skillPackage.sidecar.version,
        scenario: task,
        materializerIds,
        scorerIds,
      }),
      materializerIds,
      scorerIds,
      ...(readinessBlockers.length ? { readinessBlockers } : {}),
    });
  }
  return contracts;
}
