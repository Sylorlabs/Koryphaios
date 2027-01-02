import { statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import manifest from '../../../skills-v1/release.json';
import { V1_SKILL_PACKAGE_CATALOG, type SkillRevision } from './skills';
import { sourceFreshness } from './skill-packages';
import {
  evaluateSkillPromotion,
  listSkillEvaluationRuns,
  CURRENT_SKILL_EVAL_CONTRACT_VERSION,
  type SkillPromotionGate,
} from './skill-evaluations';
import { currentV1SkillEvaluationContracts } from '../eval/skills/skill-eval-current-contract';
import { externalEnvironmentBlockerFor } from '../eval/skills/skill-eval-external-environment-boundaries';
import type { HealthReadinessObservationScope } from '../eval/skills/skill-eval-health-readiness-observation';
import type { SkillHealthPhaseObservation } from './skill-health-phase-observation';

export const SKILL_PREVIEW_RELEASE = Object.freeze(manifest);
export type SkillPreviewStatus = 'qualified' | 'evaluating' | 'blocked' | 'unmeasured';
export interface SkillPreviewAssessment {
  status: SkillPreviewStatus;
  qualification: SkillPromotionGate['status'];
  reasons: string[];
  automaticAllowed: boolean;
  evaluationScenarios: number;
  unavailableScenarios: number;
  priorRevisionRuns?: number;
  priorRevisionFailures?: number;
}
const CACHE_MS = 30_000;
const MAX_CACHE = 1_500;
const assessments = new Map<string, { stamp: string; at: number; value: SkillPreviewAssessment }>();
const environments = new Map<
  string,
  { at: number; total: number; unavailable: number; reasons: string[] }
>();
function ledgerStamp(root: string): string {
  return ['evaluations.index.json', 'evaluations.json']
    .map((name) => {
      try {
        const stat = statSync(join(root, '.koryphaios', 'skills', name));
        return [name, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
      } catch {
        return name + ':absent';
      }
    })
    .join('|');
}
const manifestCache = new Map<string, { stamp: string; rows: Map<string, number> | null }>();
/** If the sharded ledger declares records but the verified reader has no
 * rows for that skill, do not mistake damaged evidence for a fresh preview. */
function declaredHistory(root: string, stamp: string, name: string): number | undefined {
  const cached = manifestCache.get(root);
  if (cached?.stamp === stamp) return cached.rows?.get(name) ?? (cached.rows ? undefined : -1);
  const rows = new Map<string, number>();
  try {
    const raw = JSON.parse(
      readFileSync(join(root, '.koryphaios', 'skills', 'evaluations.index.json'), 'utf8'),
    );
    if (
      raw?.version !== 1 ||
      !raw.skills ||
      typeof raw.skills !== 'object' ||
      Array.isArray(raw.skills)
    )
      throw new Error('Invalid evidence index');
    for (const value of Object.values(raw.skills) as any[]) {
      if (
        typeof value?.skill !== 'string' ||
        !Array.isArray(value.files) ||
        value.files.some((f: any) => !Number.isInteger(f?.rows) || f.rows < 0)
      )
        throw new Error('Invalid evidence shard index');
      rows.set(
        value.skill,
        value.files.reduce((count: number, f: any) => count + f.rows, 0),
      );
    }
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') {
      if (manifestCache.size >= 16) manifestCache.delete(manifestCache.keys().next().value!);
      manifestCache.set(root, { stamp, rows: null });
      return -1;
    }
  }
  if (manifestCache.size >= 16) manifestCache.delete(manifestCache.keys().next().value!);
  manifestCache.set(root, { stamp, rows });
  return rows.get(name);
}
function packageFor(name: string) {
  return [...V1_SKILL_PACKAGE_CATALOG.packages, ...V1_SKILL_PACKAGE_CATALOG.runtimeControls].find(
    (p) => p.sidecar.name === name,
  );
}
function executionBoundaries(
  skillPackage: NonNullable<ReturnType<typeof packageFor>>,
  healthReadinessScope?: HealthReadinessObservationScope,
  healthPhaseObservation?: SkillHealthPhaseObservation,
) {
  const name = skillPackage.sidecar.name;
  const cached = environments.get(name);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached;
  const tasks = skillPackage.evaluation.tasks;
  const reasons: string[] = [];
  let unavailable = 0;
  const previousHealthObservations = healthReadinessScope?.uses ?? 0;
  const contractsStartedAt = healthPhaseObservation?.begin('contracts');
  try {
    const contracts = currentV1SkillEvaluationContracts(
      skillPackage,
      CURRENT_SKILL_EVAL_CONTRACT_VERSION,
      healthReadinessScope,
      healthPhaseObservation,
    );
    for (const task of tasks) {
      const contract = contracts.get(task.id);
      const placeholder = contract?.materializerIds.every((id) =>
        id.includes('/external-environment-gate'),
      );
      const blockers = contract?.readinessBlockers ?? [];
      const problem = !contract
        ? ['No current registered evaluator contract.']
        : placeholder
          ? [
              externalEnvironmentBlockerFor(task.id) ??
                'The required execution environment is unavailable.',
            ]
          : [...blockers];
      if (problem.length) {
        unavailable++;
        reasons.push(...problem);
      }
    }
  } catch {
    unavailable = tasks.length;
    reasons.push('The current evaluator contract is unavailable.');
  } finally {
    if (contractsStartedAt !== undefined)
      healthPhaseObservation?.finish('contracts', contractsStartedAt);
  }
  const value = {
    at: Date.now(),
    total: tasks.length,
    unavailable,
    reasons: [...new Set(reasons)],
  };
  // A shared UI observation is not an execution-admission cache entry. Keep
  // the existing environment cache for calculations that did not use it.
  if (!healthReadinessScope || healthReadinessScope.uses === previousHealthObservations) {
    environments.set(name, value);
  }
  return value;
}

/** Current eligible evidence only. Previous-revision evidence counts are a
 * disclosure, never an authority or score. Evaluation readiness is an additional
 * boundary, not a claim that any scenario was actually run. */
export function previewAssessmentFor(
  root: string,
  skill: SkillRevision,
  knownGate?: SkillPromotionGate | null,
  priorRevisionRuns?: number,
  priorRevisionFailures?: number,
  healthReadinessScope?: HealthReadinessObservationScope,
  healthPhaseObservation?: SkillHealthPhaseObservation,
): SkillPreviewAssessment | undefined {
  // The optional diagnosis is UI-only, never default execution admission.
  const observation = knownGate === undefined ? undefined : healthPhaseObservation;
  const previewStartedAt = observation?.begin('preview');
  const skillPackage = packageFor(skill.name);
  if (!skillPackage) {
    if (previewStartedAt !== undefined) observation?.finish('preview', previewStartedAt);
    return;
  }
  const stamp = ledgerStamp(root);
  const key = JSON.stringify([root, skill.name, skill.source, skill.state, skill.hash]);
  const cached = assessments.get(key);
  if (knownGate === undefined && cached?.stamp === stamp && Date.now() - cached.at < CACHE_MS)
    return cached.value;
  let gate: SkillPromotionGate | null = knownGate ?? null;
  let evidenceUnavailable = false;
  try {
    if (knownGate === undefined) gate = evaluateSkillPromotion(root, skill.name, skill.hash);
  } catch {
    evidenceUnavailable = true;
  }
  const qualification = gate?.status ?? 'unmeasured';
  const declared = declaredHistory(root, stamp, skill.name);
  if (declared === -1) evidenceUnavailable = true;
  else if (declared && qualification === 'unmeasured') {
    if (knownGate === undefined) {
      if (!listSkillEvaluationRuns(root, skill.name).length) evidenceUnavailable = true;
    } else if (!priorRevisionRuns && !gate) evidenceUnavailable = true;
  }
  if (knownGate === undefined && ledgerStamp(root) !== stamp) evidenceUnavailable = true;
  const execution = executionBoundaries(
    skillPackage,
    knownGate === undefined ? undefined : healthReadinessScope,
    observation,
  );
  const stale = skillPackage.sidecar.sources.filter(
    (source) => sourceFreshness(source) === 'stale',
  );
  const reasons = [
    ...(!skill.validation.valid ? skill.validation.errors : []),
    ...(skill.state !== 'active' ? ['This revision is an inactive draft.'] : []),
    ...(evidenceUnavailable ? ['Current evaluation evidence could not be read.'] : []),
    ...(stale.length ? ['Source provenance is stale; refresh before automatic use.'] : []),
    ...execution.reasons,
    ...(gate?.reasons ?? ['No eligible observations recorded for this exact revision.']),
  ];
  const blocked =
    skill.state !== 'active' ||
    !skill.validation.valid ||
    evidenceUnavailable ||
    stale.length > 0 ||
    qualification === 'blocked' ||
    (execution.total > 0 && execution.unavailable === execution.total);
  const status: SkillPreviewStatus = blocked
    ? 'blocked'
    : qualification === 'ready'
      ? 'qualified'
      : qualification === 'insufficient-evidence'
        ? 'evaluating'
        : 'unmeasured';
  const value: SkillPreviewAssessment = {
    status,
    qualification,
    automaticAllowed: !blocked,
    evaluationScenarios: execution.total,
    unavailableScenarios: execution.unavailable,
    reasons: [...new Set(reasons)],
    ...(priorRevisionRuns !== undefined ? { priorRevisionRuns } : {}),
    ...(priorRevisionFailures !== undefined ? { priorRevisionFailures } : {}),
  };
  // A UI ledger snapshot can predate a concurrent update; do not install it
  // as an execution-admission cache. Actual admission recomputes from current
  // evidence and only caches when the evidence stamp stayed unchanged.
  if (knownGate === undefined && ledgerStamp(root) === stamp) {
    if (assessments.size >= MAX_CACHE) assessments.delete(assessments.keys().next().value!);
    assessments.set(key, { stamp, at: Date.now(), value });
  }
  if (previewStartedAt !== undefined) observation?.finish('preview', previewStartedAt);
  return value;
}
export function previewBlockReason(root: string, skill: SkillRevision): string | undefined {
  if (!skill.validation.valid) return skill.validation.errors[0] ?? 'Invalid skill.';
  const assessment = previewAssessmentFor(root, skill);
  return assessment && !assessment.automaticAllowed
    ? (assessment.reasons[0] ?? 'V0.5 preview skill is blocked.')
    : undefined;
}
