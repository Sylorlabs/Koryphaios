#!/usr/bin/env bun
/**
 * Skill V5 evaluation inspector — read-only diagnostics over the skill
 * evaluation ledger and the skill registry.
 *
 * This is the consolidation of the ad-hoc `scripts/tmp-*.ts` probes used
 * during the V5 qualification campaign. It never writes: it reads the ledger
 * under `<root>/.koryphaios/skills/`, the installed skill registry, and the
 * `skills-v5/` package catalog.
 *
 * Usage:
 *   bun run --no-env-file scripts/skill-eval-inspect.ts <command> [args]
 *
 * Commands:
 *   packages                              load the V5 catalog, report count/errors
 *   valid <skills...>                     registry state, validation, revision hash
 *   gate <skills...|--group G>            promotion gate status, metrics, reasons
 *   census <skills...|--group G>          one-line gate + run census per skill
 *   nearready                             bucket non-ready skills by remaining blockers
 *   runs <skill> [--last N]               last N deterministic runs (default 6)
 *   failing <skill>                       current-revision candidates that failed or verify < 0.8
 *   run <skill> <id-substrings...>        runs whose id contains a substring
 *   run-artifacts <skill> <run-id>        full artifact JSON for one run
 *   pairs <skills...|--group G>           latest comparison groups + missing artifacts
 *   series <skill>                        per-series with/without-skill paired deltas
 *   regressions [skills...|--group G]     open regression sources (--evidence: failure lines)
 *   contracts <skills...|--group G>       materializer/scorer ids + contract hash per task
 *   failchecks <skill>                    failing evidence checks from recent runs
 *   lastfail <skills...|--group G>        most recent failing candidate run per skill
 *
 * Skill selection: positional skill names, `--group all` (every active+valid
 * skill), or `--group backend-suite` (the backend-engineering cohort the
 * campaign probes were hard-coded to).
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CURRENT_SKILL_EVAL_CONTRACT_VERSION,
  evaluateSkillPromotion,
  listOpenSkillRegressionSources,
  listSkillEvaluationRuns,
} from '../backend/src/kory/skill-evaluations';
import { loadV5SkillPackages } from '../backend/src/kory/skill-packages';
import { listSkills } from '../backend/src/kory/skills';
import {
  BUILTIN_SKILL_EVAL_MATERIALIZERS,
  BUILTIN_SKILL_EVAL_SCORERS,
} from '../backend/src/eval/skills/skill-eval-fixtures';
import { skillEvaluationV5ContractHash } from '../backend/src/eval/skills/skill-eval-contract-hash';
import type { SkillEvalScenarioV3 } from '../backend/src/kory/skill-eval-harness';

const projectRoot = resolve(import.meta.dir, '..');

/** The backend-engineering cohort the campaign probes were hard-coded to. */
const BACKEND_SUITE = [
  'backend-engineering',
  'http-rest-engineering',
  'graphql-engineering',
  'grpc-protobuf',
  'api-contract-design',
  'in-process-backend',
  'local-service-backend',
  'network-service-backend',
  'distributed-backend',
  'event-driven-architecture',
  'stream-processing',
  'webhook-integration',
  'payment-integration',
];

type SkillRevision = ReturnType<typeof listSkills>[number];

function revisionMap(): Map<string, SkillRevision> {
  return new Map(
    listSkills(projectRoot)
      .filter((s) => s.state === 'active' && s.validation.valid)
      .map((s) => [s.name, s]),
  );
}

/** Resolve the positional args + `--group` flag into a skill-name list. */
function selectSkills(args: string[]): { skills: string[]; rest: string[] } {
  const rest: string[] = [];
  const named = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--group') {
      const group = args[++i];
      if (group === 'all') {
        for (const name of revisionMap().keys()) named.add(name);
      } else if (group === 'backend-suite') {
        for (const name of BACKEND_SUITE) named.add(name);
      } else {
        console.error(`unknown --group ${group} (expected all|backend-suite)`);
        process.exit(2);
      }
    } else {
      rest.push(arg);
    }
  }
  for (const s of rest) named.add(s);
  return { skills: [...named], rest };
}

function flag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
}

/** `--flag=value` extractor; removes the flag from args when present. */
function flagValue(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const i = args.findIndex((a) => a.startsWith(prefix));
  if (i < 0) return undefined;
  return args.splice(i, 1)[0].slice(prefix.length);
}

function activeRevision(name: string): SkillRevision | undefined {
  return revisionMap().get(name);
}

function die(message: string): never {
  console.error(message);
  process.exit(2);
}

function cmdPackages(): void {
  const r = loadV5SkillPackages(resolve(projectRoot, 'skills-v5'));
  const names = new Set(r.packages.map((p) => p.sidecar.name));
  console.log(
    'packages',
    r.packages.length,
    'has api-contract-design:',
    names.has('api-contract-design'),
    'has grpc:',
    names.has('grpc-protobuf'),
  );
  console.log('errors:', JSON.stringify((r as { errors?: unknown }).errors ?? []).slice(0, 500));
}

function cmdValid(args: string[]): void {
  const { skills } = selectSkills(args);
  if (!skills.length) die('valid requires at least one skill name');
  const wanted = new Set(skills);
  for (const s of listSkills(projectRoot).filter((s) => wanted.has(s.name))) {
    console.log(
      s.name,
      'state=',
      s.state,
      'valid=',
      s.validation.valid,
      'hash=',
      s.hash.slice(0, 8),
      JSON.stringify(s.validation).slice(0, 300),
    );
  }
}

const fmt3 = (x: number | null): string => (x === null ? 'null' : x.toFixed(3));

function cmdGate(args: string[]): void {
  const { skills } = selectSkills(args);
  if (!skills.length) die('gate requires skill names or --group');
  const revisions = revisionMap();
  for (const n of skills) {
    const s = revisions.get(n);
    if (!s) {
      console.log(`\n${n}: not active/valid`);
      continue;
    }
    const g = evaluateSkillPromotion(projectRoot, n, s.hash);
    console.log(
      `\n${n} [${g.status}] pass=${fmt3(g.passRate)} qual=${fmt3(g.quality)} ver=${fmt3(g.verification)} blind=${g.provenancedBlindReviews} human=${g.humanBlindReviews} regr=${g.openRegressions} cand=${g.candidateRuns} base=${g.baselineRuns} paired=${g.pairedBaselineCases} infra=${g.infrastructureFailures}`,
    );
    console.log(
      `  delta(pass/qual/ver)=${fmt3(g.skillBaselinePassRateDelta)}/${fmt3(g.skillBaselineQualityDelta)}/${fmt3(g.skillBaselineVerificationDelta)} routing=${g.routingObservations} p=${fmt3(g.routingPrecision)} r=${fmt3(g.routingRecall)} regressionCases=${g.regressionCases}`,
    );
    for (const r of g.reasons) console.log('   - ' + r.slice(0, 160));
  }
}

function cmdCensus(args: string[]): void {
  const { skills } = selectSkills(args);
  if (!skills.length) die('census requires skill names or --group');
  const revisions = revisionMap();
  for (const skill of skills) {
    const s = revisions.get(skill);
    if (!s) {
      console.log(`${skill}: invalid`);
      continue;
    }
    const g = evaluateSkillPromotion(projectRoot, skill, s.hash);
    const rows = listSkillEvaluationRuns(projectRoot, skill).filter(
      (r) => r.revisionHash === s.hash && r.variant !== 'without-skill',
    );
    const ft = rows.filter((r) => r.caseCategory === 'full-task');
    const ftp = ft.filter((r) => r.passed);
    const paired = new Set(
      rows.filter((r) => r.caseCategory === 'full-task').map((r) => r.comparisonId),
    );
    console.log(
      `${skill.padEnd(24)} ${g.status.padEnd(22)} cand=${rows.length} pass=${rows.filter((r) => r.passed).length} ft=${ftp.length}/${ft.length} ftPairs=${paired.size} regr=${g.openRegressions}`,
    );
  }
}

function cmdNearready(): void {
  const pkgs = listSkills(projectRoot).filter((s) => s.state === 'active' && s.validation.valid);
  const oneReview: string[] = [];
  const reviewPlusRegr: Array<[string, number]> = [];
  const reviewPlusCoverage: string[] = [];
  const other: string[] = [];
  for (const s of pkgs) {
    const g = evaluateSkillPromotion(projectRoot, s.name, s.hash);
    if (g.status === 'ready') continue;
    const reasons = (g.reasons ?? []).map((r) => r.replace(/\d+/gu, '<n>'));
    const onlyReview = reasons.length === 1 && reasons[0].startsWith('At least one blind review');
    const reviewRegr = reasons.every(
      (r) => r.startsWith('At least one blind review') || r.includes('regression case'),
    );
    const reviewCov = reasons.every(
      (r) =>
        r.startsWith('At least one blind review') ||
        r.includes('regression case') ||
        r.includes('at least two observed full-task') ||
        r.includes('Benchmark coverage is missing') ||
        r.includes('baselines are missing') ||
        r.includes('two paired full-task'),
    );
    if (onlyReview) oneReview.push(s.name);
    else if (reviewRegr) reviewPlusRegr.push([s.name, g.openRegressions ?? 0]);
    else if (reviewCov) reviewPlusCoverage.push(s.name);
    else other.push(s.name);
  }
  console.log(`ONE REVIEW AWAY (${oneReview.length}): ${oneReview.join(', ')}`);
  console.log(`\nREVIEW + CLOSE REGRESSIONS (${reviewPlusRegr.length}):`);
  for (const [n, r] of reviewPlusRegr.sort((a, b) => a[1] - b[1])) console.log(`  ${n} regr=${r}`);
  console.log(
    `\nREVIEW + REGRESSIONS + FULL ROUND (${reviewPlusCoverage.length}): ${reviewPlusCoverage.join(', ')}`,
  );
  console.log(`\nOTHER (${other.length}): ${other.join(', ')}`);
}

function cmdRuns(args: string[]): void {
  const last = Number(flagValue(args, '--last') ?? '6');
  const skill = args[0] ?? die('runs requires a skill name');
  const runs = listSkillEvaluationRuns(projectRoot, skill)
    .filter((r) => r.evaluator === 'deterministic')
    .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
  for (const r of runs.slice(-last)) {
    console.log(`\n--- ${r.id}`);
    console.log(
      `  variant=${r.variant} passed=${r.passed} q=${r.quality} v=${r.verification} at=${r.recordedAt} provider=${r.provider} model=${r.model}`,
    );
    console.log(
      `  mat=${r.materializerId} scorer=${r.deterministicScorerId} hash=${r.evaluationContractHash}`,
    );
    console.log(`  harness=${r.harnessVersion}`);
    for (const e of (r.evidence || []).slice(0, 14)) console.log(`   E: ${e.slice(0, 300)}`);
    console.log(
      `  artifacts=${(r.artifacts || []).map((a) => a.location.split('/').slice(-2).join('/')).join(', ')}`,
    );
  }
}

function cmdFailing(args: string[]): void {
  const skill = args[0] ?? die('failing requires a skill name');
  const rev = activeRevision(skill);
  if (!rev) die(`${skill}: not active/valid`);
  const runs = listSkillEvaluationRuns(projectRoot, skill).filter(
    (r) =>
      r.evaluator === 'deterministic' &&
      r.revisionHash === rev.hash &&
      !r.infrastructureFailure &&
      r.variant !== 'without-skill',
  );
  console.log(`total candidate runs at current revision: ${runs.length}`);
  for (const r of runs.filter((r) => r.verification < 0.8 || !r.passed)) {
    console.log(
      `FAIL ${r.caseId} var=${r.variant} p=${r.passed} q=${r.quality} v=${r.verification} at=${r.recordedAt} cat=${r.caseCategory} regression=${r.regressionId ?? '-'}`,
    );
    console.log(`   harness=${r.harnessVersion}`);
  }
}

function cmdRun(args: string[]): void {
  const skill = args[0] ?? die('run requires a skill name');
  const ids = args.slice(1);
  if (!ids.length) die('run requires at least one run-id substring');
  for (const r of listSkillEvaluationRuns(projectRoot, skill)) {
    if (ids.some((id) => r.id.includes(id)))
      console.log(
        r.id,
        '| rev',
        r.revisionHash.slice(0, 12),
        '| mat',
        r.materializerId,
        '| sc',
        r.deterministicScorerId,
        '|',
        r.recordedAt,
      );
  }
}

function cmdRunArtifacts(args: string[]): void {
  const skill = args[0] ?? die('run-artifacts requires a skill name');
  const id = args[1] ?? die('run-artifacts requires a run id');
  const run = listSkillEvaluationRuns(projectRoot, skill).find((r) => r.id === id);
  if (!run) die(`no run ${id} for ${skill}`);
  console.log(JSON.stringify({ id: run.id, artifacts: run.artifacts }, null, 1));
}

function cmdPairs(args: string[]): void {
  const { skills } = selectSkills(args);
  if (!skills.length) die('pairs requires skill names or --group');
  for (const skill of skills) {
    const runs = listSkillEvaluationRuns(projectRoot, skill);
    const groups = new Map<string, typeof runs>();
    for (const r of runs) {
      if (!r.comparisonId) continue;
      if (!groups.has(r.comparisonId)) groups.set(r.comparisonId, []);
      groups.get(r.comparisonId)!.push(r);
    }
    const keys = [...groups.keys()].slice(-4);
    console.log(`\n### ${skill} comparisons=${groups.size}`);
    for (const k of keys) {
      const rows = groups.get(k)!;
      const variants = rows
        .map((r) => `${r.variant}:${r.passed ? 'P' : 'F'}:${r.protocolVersion}`)
        .join(' ');
      const missing = rows
        .flatMap((r) => (r.artifacts ?? []).map((a) => a.location))
        .filter((l) => !existsSync(l)).length;
      console.log(
        `   ${k.slice(0, 64)} [${variants}] missingArtifacts=${missing} contract=${rows[0].evaluationContractHash?.slice(0, 8)}`,
      );
    }
  }
}

function cmdSeries(args: string[]): void {
  const skill = args[0] ?? die('series requires a skill name');
  const rev = activeRevision(skill);
  if (!rev) die(`${skill}: not active/valid`);
  const runs = listSkillEvaluationRuns(projectRoot, skill).filter(
    (r) => r.evaluator === 'deterministic' && r.revisionHash === rev.hash && !r.infrastructureFailure,
  );
  const byPair = new Map<string, typeof runs>();
  for (const r of runs) {
    if (!r.comparisonId) continue;
    byPair.set(r.comparisonId, [...(byPair.get(r.comparisonId) ?? []), r]);
  }
  const series = new Map<string, { key: string; cand: typeof runs; base: typeof runs; at: string }>();
  for (const [key, group] of byPair) {
    const cand = group.filter((r) => r.variant === 'with-skill');
    const base = group.filter((r) => r.variant === 'without-skill');
    if (!cand.length || !base.length) continue;
    if (cand.some((r) => r.caseCategory === 'regression')) continue;
    const r0 = cand[0];
    const sk = [r0.caseId, r0.provider, r0.model, r0.harnessVersion, r0.role, r0.medium ?? ''].join(
      '|',
    );
    const at = [...cand, ...base].reduce(
      (a, b) => (b.recordedAt > a ? b.recordedAt : a),
      '',
    );
    const cur = series.get(sk);
    if (!cur || at > cur.at || (at === cur.at && key > cur.key))
      series.set(sk, { key, cand, base, at });
  }
  const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
  let sp = 0,
    sq = 0,
    sv = 0;
  for (const s of series.values()) {
    const dp =
      mean(s.cand.map((r) => (r.passed ? 1 : 0))) - mean(s.base.map((r) => (r.passed ? 1 : 0)));
    const dq = mean(s.cand.map((r) => r.quality)) - mean(s.base.map((r) => r.quality));
    const dv =
      mean(s.cand.map((r) => r.verification)) - mean(s.base.map((r) => r.verification));
    sp += dp;
    sq += dq;
    sv += dv;
    console.log(
      `${dp >= 0 && dq >= 0 && dv >= 0 ? 'OK  ' : 'NEG '} d=${dp.toFixed(2)}/${dq.toFixed(2)}/${dv.toFixed(2)} ${s.cand[0].caseId.replace(skill + '-', '')} harness=${s.cand[0].harnessVersion.split(':').slice(0, 3).join(':')}...${s.cand[0].harnessVersion.split(':').slice(-2).join(':')} ${s.at}`,
    );
  }
  console.log(
    `\nseries=${series.size} sums pass=${sp.toFixed(2)} qual=${sq.toFixed(2)} ver=${sv.toFixed(2)} means=${(sp / series.size).toFixed(3)}/${(sq / series.size).toFixed(3)}/${(sv / series.size).toFixed(3)}`,
  );
}

function cmdRegressions(args: string[]): void {
  const withEvidence = flag(args, '--evidence');
  const { skills } = selectSkills(args);
  const revisions = revisionMap();
  const names = skills.length ? skills : [...revisions.keys()];
  for (const skill of names) {
    const rev = revisions.get(skill);
    if (!rev) continue;
    for (const r of listOpenSkillRegressionSources(projectRoot, skill, rev.hash)) {
      console.log(
        `\n### ${skill} | ${r.scenarioId} | ${r.recordedAt} | q=${r.quality} v=${r.verification} | model=${r.model}`,
      );
      console.log(
        `   mat=${r.materializerId} sc=${r.deterministicScorerId} hash=${r.evaluationContractHash?.slice(0, 16)} variant=${r.variant} role=${r.role} contractV=${r.evaluationContractVersion}`,
      );
      if (withEvidence) {
        for (const e of r.evidence || []) {
          const lines = e
            .split('\n')
            .filter((l) => /fail|Fail|error|Error|Expected|Received|not |missing/.test(l))
            .slice(0, 6);
          if (lines.length) console.log('  ' + lines.join('\n  ').slice(0, 900));
        }
      }
    }
  }
}

function cmdContracts(args: string[]): void {
  const { skills } = selectSkills(args);
  if (!skills.length) die('contracts requires skill names or --group');
  const pkgs = loadV5SkillPackages(resolve(projectRoot, 'skills-v5')).packages;
  const revisions = revisionMap();
  for (const skill of skills) {
    const p = pkgs.find((x) => x.sidecar.name === skill);
    const rev = revisions.get(skill);
    if (!p || !rev) {
      console.log(`\n## ${skill}: no active revision or V5 package`);
      continue;
    }
    console.log(`\n## ${skill} rev=${rev.hash.slice(0, 12)}`);
    for (const task of p.evaluation.tasks) {
      const scenario: SkillEvalScenarioV3 = {
        id: task.id,
        skill,
        category: 'full-task',
        prompt: task.prompt,
        expectedSelection: true,
        expectedSkills: [],
        forbiddenSkills: [],
        heldOut: true,
        adjacentSkills: [],
        tags: ['held-out', 'full-task'],
        environment: task.environment,
        falsifiableChecks: task.falsifiableChecks,
        scorers: task.scorers,
        requiredEvidence: task.requiredEvidence,
        requiredArtifacts: task.requiredArtifacts,
      };
      const mats = BUILTIN_SKILL_EVAL_MATERIALIZERS.filter((m) => m.matches(scenario)).map(
        (m) => m.id,
      );
      const scos = BUILTIN_SKILL_EVAL_SCORERS.filter((s) => s.scenarioIds.includes(task.id)).map(
        (s) => s.id,
      );
      const hash = skillEvaluationV5ContractHash({
        contractVersion: CURRENT_SKILL_EVAL_CONTRACT_VERSION,
        skill,
        packageVersion: p.sidecar.version,
        scenario: task,
        materializerIds: mats.slice().sort(),
        scorerIds: scos.slice().sort(),
      });
      console.log(
        `  ${task.id}: mats=${mats.join(',') || 'NONE'} scorers=${scos.join(',') || 'NONE'} hash=${hash.slice(0, 16)}`,
      );
    }
    for (const r of listOpenSkillRegressionSources(projectRoot, skill, rev.hash))
      console.log(
        `   OPEN ${r.scenarioId} mat=${r.materializerId} sc=${r.deterministicScorerId} hash=${r.evaluationContractHash?.slice(0, 16)} failed@${r.recordedAt}`,
      );
  }
}

function cmdFailchecks(args: string[]): void {
  const skill = args[0] ?? die('failchecks requires a skill name');
  const runs = listSkillEvaluationRuns(projectRoot, skill).filter(
    (r) => r.variant !== 'without-skill' && r.passed === false,
  );
  const seen = new Set<string>();
  for (const r of runs.slice(-6)) {
    console.log(`\n-- ${r.scenarioId ?? r.caseId} ${r.recordedAt} q=${r.quality}`);
    for (const e of r.evidence) {
      const m = e.match(/^(?:E: )?([a-z][\w/ ()-]{3,70}): fail/u);
      if (!m) continue;
      const key = m[1];
      if (seen.has(key)) continue;
      seen.add(key);
      console.log(`   FAILCHECK: ${e.replace(/\s+/gu, ' ').slice(0, 260)}`);
    }
    for (const e of r.evidence) {
      const m = e.match(/error: ([^\n]{0,140})/u);
      if (m) {
        console.log(`   ERROR: ${m[1]}`);
        break;
      }
    }
  }
}

function cmdLastfail(args: string[]): void {
  const { skills } = selectSkills(args);
  if (!skills.length) die('lastfail requires skill names or --group');
  for (const skill of skills) {
    const runs = listSkillEvaluationRuns(projectRoot, skill).filter(
      (r) => r.variant !== 'without-skill' && r.passed === false,
    );
    if (!runs.length) {
      console.log(`\n### ${skill}: no failing candidate runs`);
      continue;
    }
    const r = runs[runs.length - 1];
    console.log(
      `\n### ${skill} ${r.scenarioId ?? r.caseId} q=${Number(r.quality).toFixed(2)} ${r.recordedAt}`,
    );
    for (const e of r.evidence) {
      if (/(: fail\b|error:)/u.test(e)) {
        const one = e.replace(/\s+/gu, ' ');
        console.log('   ' + one.slice(0, 240));
        if (one.length > 240) break;
      }
    }
  }
}

const [command, ...commandArgs] = process.argv.slice(2);
switch (command) {
  case 'packages':
    cmdPackages();
    break;
  case 'valid':
    cmdValid(commandArgs);
    break;
  case 'gate':
    cmdGate(commandArgs);
    break;
  case 'census':
    cmdCensus(commandArgs);
    break;
  case 'nearready':
    cmdNearready();
    break;
  case 'runs':
    cmdRuns(commandArgs);
    break;
  case 'failing':
    cmdFailing(commandArgs);
    break;
  case 'run':
    cmdRun(commandArgs);
    break;
  case 'run-artifacts':
    cmdRunArtifacts(commandArgs);
    break;
  case 'pairs':
    cmdPairs(commandArgs);
    break;
  case 'series':
    cmdSeries(commandArgs);
    break;
  case 'regressions':
    cmdRegressions(commandArgs);
    break;
  case 'contracts':
    cmdContracts(commandArgs);
    break;
  case 'failchecks':
    cmdFailchecks(commandArgs);
    break;
  case 'lastfail':
    cmdLastfail(commandArgs);
    break;
  case '--help':
  case '-h':
  case undefined:
    console.log((await Bun.file(import.meta.path).text()).split('\n').slice(1, 36).join('\n'));
    break;
  default:
    die(`unknown command ${command} — see --help`);
}
