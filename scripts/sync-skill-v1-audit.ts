import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import {
  BUNDLED_SKILL_DEFINITIONS,
  V1_SKILL_PACKAGE_CATALOG,
  auditBundledSkillDefinitions,
  readCurrentAuthoredV1AuditRevisions,
} from '../backend/src/kory/skills';
import { evaluateSkillPromotion } from '../backend/src/kory/skill-evaluations';
import {
  reconcileV1AuditLedgerFromEvaluations,
  syncV1AuditLedger,
} from '../backend/src/kory/skill-v1-audit';

const projectRoot = resolve(import.meta.dir, '..');
const audit = auditBundledSkillDefinitions();
if (!audit.valid) {
  throw new Error(`Cannot sync V1 audit ledger: ${audit.errors.join('; ')}`);
}

let ledger = syncV1AuditLedger(
  projectRoot,
  BUNDLED_SKILL_DEFINITIONS,
  V1_SKILL_PACKAGE_CATALOG.packages,
  {
    baseCount: audit.baseCount,
    professionalCount: audit.professionalCount,
  },
);

const activeRevisions = readCurrentAuthoredV1AuditRevisions(V1_SKILL_PACKAGE_CATALOG.packages);
const promotionGates = new Map(
  V1_SKILL_PACKAGE_CATALOG.packages.flatMap((skillPackage) => {
    const revision = activeRevisions.get(skillPackage.sidecar.name);
    return revision
      ? [
          [
            skillPackage.sidecar.name,
            evaluateSkillPromotion(projectRoot, revision.name, revision.hash),
          ] as const,
        ]
      : [];
  }),
);
ledger = reconcileV1AuditLedgerFromEvaluations(projectRoot, promotionGates);

const ledgerPath = resolve(projectRoot, 'skills-v1', 'audit-ledger.json');
const formatResult = spawnSync('bunx', ['prettier', '--write', ledgerPath], {
  cwd: projectRoot,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
  shell: process.platform === 'win32',
});
if (formatResult.status !== 0) {
  throw new Error(
    formatResult.stderr.trim() || formatResult.stdout.trim() || 'Could not format V1 audit ledger',
  );
}

const counts = ledger.records.reduce<Record<string, number>>((accumulator, record) => {
  accumulator[record.v1Status] = (accumulator[record.v1Status] ?? 0) + 1;
  return accumulator;
}, {});

// Persisted audit progress is historical for packages without an exact current
// authored revision. Reconciliation above intentionally omitted those gates.
const auditRows = new Map(ledger.records.map((record) => [record.skill, record]));
const currentAuthoredStatusCounts: Record<string, number> = {};
const unavailableAuthoredRevisions: string[] = [];
for (const skillPackage of V1_SKILL_PACKAGE_CATALOG.packages) {
  const name = skillPackage.sidecar.name;
  const record = activeRevisions.has(name) ? auditRows.get(name) : undefined;
  const status = record?.v1Status ?? 'unavailable';
  if (!record) unavailableAuthoredRevisions.push(name);
  currentAuthoredStatusCounts[status] = (currentAuthoredStatusCounts[status] ?? 0) + 1;
}

console.log(
  JSON.stringify(
    {
      path: 'skills-v1/audit-ledger.json',
      librarySize: ledger.librarySize,
      packageCount: V1_SKILL_PACKAGE_CATALOG.packages.length,
      statusCounts: counts,
      statusCountsBasis: 'persisted-audit-ledger',
      currentAuthoredStatusCounts,
      currentAuthoredStatusCountsBasis: 'exact-authored-revision-after-audit-reconciliation',
      unavailableAuthoredRevisions,
    },
    null,
    2,
  ),
);
