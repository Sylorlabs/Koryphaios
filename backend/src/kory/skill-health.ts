import {
  buildSkillEvaluationCard,
  loadSkillEvaluationSnapshot,
  useSkillEvaluationSnapshot,
} from './skill-evaluations';
import { listSkills, type SkillRevision } from './skills';
import { listSkillStewards, type SkillStewardRecord } from './skill-stewards';
import { listSkillUsage } from './skill-usage';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import {
  previewAssessmentFor,
  SKILL_PREVIEW_RELEASE,
  type SkillPreviewAssessment,
} from './skill-preview';
import {
  createHealthReadinessObservationScope,
  type HealthReadinessObservationScope,
} from '../eval/skills/skill-eval-health-readiness-observation';
import type { SkillHealthPhaseObservation } from './skill-health-phase-observation';

export interface SkillHealthRecord {
  name: string;
  source: SkillRevision['source'];
  state: SkillRevision['state'];
  hash: string;
  version: string;
  steward: Pick<
    SkillStewardRecord,
    'agentId' | 'displayLabel' | 'provider' | 'model' | 'status' | 'lastCompletedAt' | 'lastOutcome'
  > | null;
  lastBenchmarkAt: string | null;
  routingPrecision: number | null;
  routingRecall: number | null;
  qualityDelta: number | null;
  openRegressions: number;
  usageCount: number;
  lastUsedAt: string | null;
  conflicts: string[];
  dependencies: string[];
  promotionState: 'unmeasured' | 'insufficient-evidence' | 'blocked' | 'ready';
  preview?: SkillPreviewAssessment;
}

export interface SkillHealthSnapshot {
  generatedAt: string;
  release: typeof SKILL_PREVIEW_RELEASE;
  records: SkillHealthRecord[];
  summary: {
    revisions: number;
    active: number;
    stewarded: number;
    ready: number;
    blocked: number;
    openRegressions: number;
    previewCounts: Record<SkillPreviewAssessment['status'], number>;
  };
}

/** How long one stretch of scoring may hold the server before yielding. */
const SLICE_MS = 100;

const inFlight = new Map<string, Promise<SkillHealthSnapshot>>();
const recent = new Map<string, { key: string; at: number; value: SkillHealthSnapshot }>();
function healthKey(root: string, revisions: SkillRevision[]) {
  const stamps = ['evaluations.index.json', 'evaluations.json', 'stewards.json', 'usage.json'].map(
    (file) => {
      try {
        const st = statSync(join(root, '.koryphaios', 'skills', file));
        return [st.ino, st.size, st.mtimeMs, st.ctimeMs];
      } catch {
        return [];
      }
    },
  );
  return JSON.stringify([stamps, revisions.map((r) => [r.name, r.source, r.state, r.hash])]);
}

/**
 * Health for every skill revision. Scoring a mature library takes many seconds,
 * so it yields between skills, and callers asking while one is being built share
 * it instead of parsing a second copy of the ledger.
 */
export function buildSkillHealthSnapshot(
  projectRoot: string,
  healthPhaseObservation?: SkillHealthPhaseObservation,
): Promise<SkillHealthSnapshot> {
  const revisionsStartedAt = healthPhaseObservation?.begin('revision-catalog');
  const revisions = listSkills(projectRoot);
  if (revisionsStartedAt !== undefined)
    healthPhaseObservation?.finish('revision-catalog', revisionsStartedAt);
  const keyStartedAt = healthPhaseObservation?.begin('health-key');
  const key = healthKey(projectRoot, revisions);
  if (keyStartedAt !== undefined) healthPhaseObservation?.finish('health-key', keyStartedAt);
  const cached = recent.get(projectRoot);
  if (cached?.key === key && Date.now() - cached.at < 15_000) {
    healthPhaseObservation?.mark('health:recent', cached.value.records.length);
    return Promise.resolve(cached.value);
  }
  let pending = inFlight.get(projectRoot + '|' + key);
  if (!pending) {
    pending = healthSnapshot(projectRoot, revisions, healthPhaseObservation)
      .then((value) => {
        if (recent.size >= 16) recent.delete(recent.keys().next().value!);
        recent.set(projectRoot, { key, at: Date.now(), value });
        return value;
      })
      .finally(() => inFlight.delete(projectRoot + '|' + key));
    inFlight.set(projectRoot + '|' + key, pending);
  } else {
    healthPhaseObservation?.mark('health:coalesced');
  }
  return pending;
}

/** Score one exact current revision with the same ledger/usage/steward view as full health.
 * Missing or replaced revisions are not scored from a caller's stale copy. */
export function buildSkillHealthRecord(
  projectRoot: string,
  revision: Pick<SkillRevision, 'name' | 'source' | 'state' | 'hash'>,
): SkillHealthRecord | undefined {
  const current = listSkills(projectRoot).find(
    (skill) =>
      skill.name === revision.name &&
      skill.source === revision.source &&
      skill.state === revision.state &&
      skill.hash === revision.hash,
  );
  return current ? createHealthRecordScorer(projectRoot)(current) : undefined;
}

function createHealthRecordScorer(
  projectRoot: string,
  healthReadinessScope?: HealthReadinessObservationScope,
  healthPhaseObservation?: SkillHealthPhaseObservation,
): (skill: SkillRevision) => SkillHealthRecord {
  const stewards = new Map(listSkillStewards(projectRoot).map((item) => [item.skill, item]));
  const usage = new Map(listSkillUsage(projectRoot).map((item) => [item.skill, item]));
  const ledgerStartedAt = healthPhaseObservation?.begin('ledger');
  const ledger = loadSkillEvaluationSnapshot(projectRoot);
  if (ledgerStartedAt !== undefined) healthPhaseObservation?.finish('ledger', ledgerStartedAt);
  const runs = ledger.all;
  const runsByRevision = new Map<string, typeof runs>();
  const runsByName = new Map<string, number>();
  const failuresByName = new Map<string, number>();
  const unsuccessful = (run: (typeof runs)[number]) =>
    run.variant !== 'without-skill' &&
    !run.infrastructureFailure &&
    (!run.passed || run.integrityFailure);
  for (const run of runs) {
    runsByName.set(run.skill, (runsByName.get(run.skill) ?? 0) + 1);
    if (unsuccessful(run)) failuresByName.set(run.skill, (failuresByName.get(run.skill) ?? 0) + 1);
    const key = `${run.skill}:${run.revisionHash}`;
    const grouped = runsByRevision.get(key);
    if (grouped) grouped.push(run);
    else runsByRevision.set(key, [run]);
  }

  return (skill: SkillRevision): SkillHealthRecord => {
    const revisionRuns = runsByRevision.get(`${skill.name}:${skill.hash}`) ?? [];
    const qualificationStartedAt = healthPhaseObservation?.begin('qualification');
    const gate = revisionRuns.length
      ? useSkillEvaluationSnapshot(ledger, () => buildSkillEvaluationCard(projectRoot, skill).gate)
      : null;
    if (qualificationStartedAt !== undefined)
      healthPhaseObservation?.finish('qualification', qualificationStartedAt);
    const lastBenchmarkAt = revisionRuns.length
      ? revisionRuns
          .map((run) => run.recordedAt)
          .sort((left, right) => Date.parse(right) - Date.parse(left))[0]
      : null;
    const steward = stewards.get(skill.name);
    const usageRecord = usage.get(skill.name);
    return {
      name: skill.name,
      source: skill.source,
      state: skill.state,
      hash: skill.hash,
      version: skill.metadata.version,
      steward: steward
        ? {
            agentId: steward.agentId,
            displayLabel: steward.displayLabel,
            provider: steward.provider,
            model: steward.model,
            status: steward.status,
            lastCompletedAt: steward.lastCompletedAt,
            lastOutcome: steward.lastOutcome,
          }
        : null,
      lastBenchmarkAt,
      routingPrecision: gate?.routingPrecision ?? null,
      routingRecall: gate?.routingRecall ?? null,
      qualityDelta: gate?.skillBaselineQualityDelta ?? gate?.baselineDelta ?? null,
      openRegressions: gate?.openRegressions ?? 0,
      usageCount: usageRecord?.count ?? 0,
      lastUsedAt: usageRecord?.lastUsedAt ?? null,
      conflicts: [...skill.metadata.conflicts],
      dependencies: [...new Set([...skill.metadata.broader, ...skill.metadata.requires])],
      promotionState: gate?.status ?? 'unmeasured',
      preview: previewAssessmentFor(
        projectRoot,
        skill,
        gate,
        (runsByName.get(skill.name) ?? 0) - revisionRuns.length,
        (failuresByName.get(skill.name) ?? 0) - revisionRuns.filter(unsuccessful).length,
        healthReadinessScope,
        healthPhaseObservation,
      ),
    };
  };
}

async function healthSnapshot(
  projectRoot: string,
  revisions: SkillRevision[],
  healthPhaseObservation?: SkillHealthPhaseObservation,
): Promise<SkillHealthSnapshot> {
  const setupStartedAt = healthPhaseObservation?.begin('scorer-setup');
  const score = createHealthRecordScorer(
    projectRoot,
    createHealthReadinessObservationScope(),
    healthPhaseObservation,
  );
  if (setupStartedAt !== undefined) healthPhaseObservation?.finish('scorer-setup', setupStartedAt);
  healthPhaseObservation?.mark('health:score-start', 0, revisions.length);
  const records: SkillHealthRecord[] = [];
  let sliceStartedAt = performance.now();
  for (const skill of revisions) {
    if (performance.now() - sliceStartedAt >= SLICE_MS) {
      // A real timer turn, so queued requests (the health probe) are served.
      await new Promise((resolve) => setTimeout(resolve, 0));
      sliceStartedAt = performance.now();
    }
    records.push(score(skill));
    if (healthPhaseObservation && (records.length === 1 || records.length % 16 === 0)) {
      healthPhaseObservation.mark('health:score-progress', records.length, revisions.length);
    }
  }
  healthPhaseObservation?.mark('health:score-end', records.length, revisions.length);
  const firstParty = new Map<string, SkillHealthRecord>();
  for (const row of records) {
    if (
      row.state === 'active' &&
      row.preview &&
      (!firstParty.has(row.name) || row.source === 'personal')
    )
      firstParty.set(row.name, row);
  }
  const previewCounts = { qualified: 0, evaluating: 0, blocked: 0, unmeasured: 0 };
  for (const row of firstParty.values()) previewCounts[row.preview!.status]++;
  return {
    generatedAt: new Date().toISOString(),
    release: SKILL_PREVIEW_RELEASE,
    records,
    summary: {
      previewCounts,
      revisions: records.length,
      active: records.filter((record) => record.state === 'active').length,
      stewarded: records.filter((record) => record.steward?.status === 'active').length,
      ready: records.filter((record) => record.promotionState === 'ready').length,
      blocked: records.filter((record) => record.promotionState === 'blocked').length,
      openRegressions: records.reduce((sum, record) => sum + record.openRegressions, 0),
    },
  };
}
