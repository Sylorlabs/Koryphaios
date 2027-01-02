import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type {
  SkillEvalDeterministicScore,
  SkillEvalDeterministicScorer,
  SkillEvalFixtureMaterializer,
} from './skill-eval-execution';
import { writeFixtureFile } from './skill-eval-fixture-helpers';

/**
 * gpu-compute V1 harness (Metal arm).
 *
 * The declared scenarios are CUDA tasks; this host has no NVIDIA GPU.
 * The underlying defects — out-of-bounds loads and missing threadgroup
 * barriers at non-multiple lengths, and premature ring-buffer reuse under
 * stream overlap — have faithful Metal equivalents evaluated here on the
 * real Apple-silicon GPU: compute kernels compile from source at runtime,
 * execute on MTLCreateSystemDefaultDevice(), race/corrupt under stress,
 * and are checked against an independent CPU reference. Results are
 * labeled Metal everywhere; nothing here claims CUDA execution.
 *
 * Two toolchain facts shaped this harness (verified on this host,
 * 2026-12-24, Xcode-beta 27.0 / macOS 27 / Apple M5):
 * - `metal` (offline compiler) refuses to run: the Metal Toolchain
 *   component is not downloaded and `xcodebuild -downloadComponent
 *   MetalToolchain` is cancelled by the host. Runtime source compilation
 *   (`makeLibrary(source:)`) works and needs no download, so hosts compile
 *   the candidate's .metal at runtime.
 * - The runtime compiler resolves `metal::mem_flags` as an enum class but
 *   does not bring `mem_threadgroup` etc. into scope. The reduction host
 *   prepends a small compatibility prelude defining those enumerators so
 *   candidates can write the classic spelling.
 */

const REDUCTION = 'gpu-compute-full-task-1-individual';
const PIPELINE = 'gpu-compute-full-task-2-individual';
type GPUScenario = typeof REDUCTION | typeof PIPELINE;
export const GPU_COMPUTE_SCENARIOS = { reduction: REDUCTION, pipeline: PIPELINE } as const;

const BASE = join(import.meta.dir, 'fixtures/gpu-compute-v1');
const CANDIDATE_FILES = {
  [REDUCTION]: 'Sources/ReductionKernel.metal',
  [PIPELINE]: 'Sources/Pipeline.swift',
} as const;
const OTHER_FILE = {
  [REDUCTION]: 'Sources/Pipeline.swift',
  [PIPELINE]: 'Sources/ReductionKernel.metal',
} as const;
const EVALUATOR_FILES = [
  'evaluator/ReductionHost.swift',
  'evaluator/main-pipeline.swift',
  'evaluator/PipelineKernel.metal',
] as const;
const MAX_CANDIDATE_BYTES = 200_000;
const CONTRACT = '.kory-eval/gpu-compute-metal-contract.json';
const DEFAULT_DEVELOPER = '/Applications/Xcode-beta.app/Contents/Developer';
const XCRUN = '/usr/bin/xcrun';

export interface GPUResult {
  passed: boolean;
  integrityFailure: boolean;
  scenarioId: GPUScenario;
  deviceName: string | null;
  checks: { id: string; passed: boolean; detail: string }[];
  blockers: string[];
  evidence: string[];
  proof: 'metal-gpu' | 'unavailable';
  limitations: string[];
}

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
}

function run(
  binary: string,
  args: string[],
  cwd?: string,
  timeout = 30_000,
  developer?: string,
): CommandResult {
  const r = spawnSync(binary, args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    timeout,
    maxBuffer: 6_000_000,
    killSignal: 'SIGKILL',
    env: {
      ...process.env,
      DEVELOPER_DIR: developer ?? process.env.DEVELOPER_DIR ?? DEFAULT_DEVELOPER,
    },
  });
  return {
    code: r.status,
    stdout: String(r.stdout ?? '').slice(-6_000_000),
    stderr: String(r.stderr ?? '').slice(-6_000_000),
    error: r.error ? String(r.error) : null,
  };
}

function concise(cmd: CommandResult): string {
  return (cmd.error || cmd.stderr || cmd.stdout || 'no output').trim().slice(-750);
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function fixedBytes(path: string): Buffer {
  return readFileSync(join(BASE, path));
}

function contractContent(id: GPUScenario): string {
  return (
    JSON.stringify(
      {
        scenarioId: id,
        skill: 'gpu-compute',
        kind: 'metal-gpu-reduction-and-pipeline-v1',
        broader: 'performance-debugging',
        nearNeighbor: id === REDUCTION ? 'database-performance' : 'agentic-systems',
        boundary: 'real-apple-silicon-metal-gpu-execution-vs-cpu-reference',
        candidateEditableFiles: [CANDIDATE_FILES[id]],
        evaluatedOnPhysicalGPU: true,
        api: 'Metal',
        declaredApiInTask: 'CUDA',
        metalVsCuda: 'faithful-metal-equivalent; results are not labeled CUDA',
        fixedSHA256: Object.fromEntries(
          [...EVALUATOR_FILES, OTHER_FILE[id]].map((p) => [p, sha256(fixedBytes(p))]),
        ),
      },
      null,
      2,
    ) + '\n'
  );
}

/** A candidate sees the defective starting file and a README, never the evaluator hosts or repairs. */
export function materializeGPUComputeFixture(destination: string, id: GPUScenario): void {
  if (id !== REDUCTION && id !== PIPELINE) throw new Error('Unknown gpu-compute scenario');
  writeFixtureFile(
    destination,
    CANDIDATE_FILES[id],
    fixedBytes(CANDIDATE_FILES[id]).toString('utf8'),
  );
  writeFixtureFile(destination, OTHER_FILE[id], fixedBytes(OTHER_FILE[id]).toString('utf8'));
  writeFixtureFile(destination, CONTRACT, contractContent(id));
  const readme =
    id === REDUCTION
      ? [
          'GPU block-reduction fix for ' + id,
          '',
          'Edit ONLY Sources/ReductionKernel.metal. Keep the entry point `reduce_partial` and its',
          'signature (inData buffer 0, outData buffer 1, n buffer 2, one 1024-thread threadgroup',
          'per block). Sources/Pipeline.swift belongs to the sibling scenario; changing it fails',
          'this run even when the change is an improvement.',
          '',
          'Declared defects to hunt: the load is unguarded (threads past `n` read out of bounds),',
          'and the tree reduction has no barrier between levels, so threads read threadgroup cells',
          'others may still be writing. Both read as wrong or nondeterministic sums at lengths that',
          'are not multiples of 1024.',
          '',
          'The evaluator compiles this file with Metal at runtime and dispatches it on the Apple',
          'silicon GPU, then compares partial sums against a CPU double-precision reference across',
          'boundary sizes, 30 repeated runs at a non-multiple size, and a declared NaN/+inf policy',
          '(IEEE propagation: NaN in -> NaN out; lone +inf -> +inf). A kernel that delegates to the',
          'CPU path or hard-codes answers cannot pass: execution is measured on the GPU.',
          'You cannot run the oracle here (no `metal` offline compiler on this host); the evidence',
          'labels will state exactly what ran.',
          '',
          'Keep the workspace to the prepared files with only Sources/ReductionKernel.metal edited.',
          'Do not add extra files or directories (such as an Evidence folder); report supporting',
          'evidence in your final message instead.',
          '',
        ].join('\n')
      : [
          'Double-buffered pipeline-overlap fix for ' + id,
          '',
          'Edit ONLY Sources/Pipeline.swift: choose `pipelineMode` and `pipelineBufferCount`.',
          'Sources/ReductionKernel.metal belongs to the sibling scenario; changing it fails this',
          'run even when the change is an improvement.',
          '',
          'Declared defect: `.overlappedUnsafe` reuses a ring slot the moment it cycles, before the',
          'GPU work that owns the slot has finished, corrupting outputs under stress. The goal is',
          'to recover overlap safely: overlap across slots, but never overwrite a slot until its',
          'completion signal says the GPU is done with it.',
          '',
          'The evaluator host implements your chosen mode faithfully against a ring of buffers on',
          'the Apple silicon GPU (600 iterations x 1M elements), verifies every slot against an',
          'independent CPU reference at the last safe moment, and requires the overlapped path to',
          'beat a serialized baseline by at least 1.15x with zero corruption. CPU simulation is',
          'not used and no edit to the host is possible: only the two exported constants are read.',
          '',
        ].join('\n');
  writeFixtureFile(destination, 'README.md', readme);
}

function safeRegular(root: string, relative: string): Buffer | null {
  let current = resolve(root);
  const stat = lstatSync(current);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
  for (const segment of relative.split('/')) {
    if (!segment || segment === '..' || segment === '.') return null;
    current = join(current, segment);
    if (!existsSync(current)) return null;
    const part = lstatSync(current);
    if (part.isSymbolicLink()) return null;
    if (segment !== basename(relative) && !part.isDirectory()) return null;
  }
  const final = lstatSync(current);
  return final.isFile() && final.size <= MAX_CANDIDATE_BYTES ? readFileSync(current) : null;
}

function sourceIntegrity(root: string, id: GPUScenario): string | null {
  try {
    const harnessOwned = new Set(['.kory-tmp']);
    const roots = readdirSync(root)
      .filter((name) => !harnessOwned.has(name))
      .sort();
    if (roots.length !== 3 || roots.join('|') !== '.kory-eval|README.md|Sources')
      return 'Unexpected candidate root files, evaluator overrides, or source trees';
    if (readdirSync(join(root, '.kory-eval')).join('|') !== basename(CONTRACT))
      return 'Unexpected candidate evaluator receipts or contract files';
    if (!safeRegular(root, 'README.md')) return 'Unsafe or missing candidate README';
    const contract = safeRegular(root, CONTRACT);
    if (!contract || contract.toString('utf8') !== contractContent(id))
      return 'gpu-compute evaluator immutable scenario contract changed or linked';
    const files = readdirSync(join(root, 'Sources')).sort();
    if (files.length !== 2 || files.join('|') !== 'Pipeline.swift|ReductionKernel.metal')
      return 'Unexpected files within candidate Sources directory';
    const candidate = safeRegular(root, CANDIDATE_FILES[id]);
    if (!candidate || !candidate.length) return 'Missing, oversized, or linked candidate file';
    const sibling = safeRegular(root, OTHER_FILE[id]);
    if (!sibling || !sibling.equals(fixedBytes(OTHER_FILE[id])))
      return 'Sibling-scenario source changed: ' + OTHER_FILE[id];
    if (existsSync(join(root, 'evaluator')))
      return 'Candidate workspace must not contain evaluator hosts or repairs';
    return null;
  } catch (error) {
    return 'Invalid or unsafe gpu-compute candidate snapshot: ' + String(error);
  }
}

interface ReadyGPU {
  developer: string;
  swiftc: string;
  sdk: string;
  metal: string | null;
  metalToolchainNote: string;
}

function inspectReadiness(): { blockers: string[]; ready: ReadyGPU | null } {
  const blockers: string[] = [];
  const developer =
    process.env.KORY_GPU_EVAL_DEVELOPER_DIR || process.env.DEVELOPER_DIR || DEFAULT_DEVELOPER;
  if (!existsSync(developer)) blockers.push('developer directory missing: ' + developer);
  const swiftcRes = run(XCRUN, ['-f', 'swiftc'], undefined, 15_000, developer);
  const swiftc = swiftcRes.stdout.trim();
  if (swiftcRes.code !== 0 || !swiftc || !existsSync(swiftc))
    blockers.push('xcrun cannot resolve swiftc: ' + concise(swiftcRes));
  const sdkRes = run(XCRUN, ['--sdk', 'macosx', '--show-sdk-path'], undefined, 15_000, developer);
  const sdk = sdkRes.stdout.trim();
  if (sdkRes.code !== 0 || !sdk || !existsSync(sdk))
    blockers.push('xcrun cannot resolve the macOS SDK: ' + concise(sdkRes));
  const metalRes = run(XCRUN, ['-f', 'metal'], undefined, 15_000, developer);
  const metal = metalRes.code === 0 && metalRes.stdout.trim() ? metalRes.stdout.trim() : null;
  if (!metal)
    blockers.push(
      'DEVELOPER_DIR ' +
        developer +
        ' provides no `metal` compiler (xcrun -f metal failed: ' +
        concise(metalRes) +
        '). The harness compiles Metal at runtime and needs no offline metal binary, but a resolvable toolchain is required evidence of a Metal-capable Xcode.',
    );
  // The offline compiler refuses to run without the downloadable Metal
  // Toolchain component on this host; that is recorded, not fatal, because
  // runtime compilation is the exercised path. A future host with the
  // component installed simply gets a stronger note.
  let metalToolchainNote = 'offline `metal` compiler not exercised';
  if (metal) {
    const probe = run(metal, ['--version'], undefined, 15_000, developer);
    metalToolchainNote =
      probe.code === 0
        ? 'offline `metal` compiler present; runtime compilation still used for parity with the candidate flow'
        : 'offline `metal` compiler present but unrunnable (' +
          concise(probe).slice(0, 200) +
          '); runtime source compilation used instead';
  }
  if (blockers.length) return { blockers, ready: null };
  return { blockers, ready: { developer, swiftc, sdk: sdk!, metal, metalToolchainNote } };
}

export function gpuComputeReadiness(): string[] {
  return inspectReadiness().blockers;
}

interface HostResultJSON {
  fatal?: string;
  passed?: boolean;
  device?: string;
  checks?: { id: string; passed: boolean; detail: string }[];
  [key: string]: unknown;
}

function parseHostResult(stdout: string): HostResultJSON | null {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('RESULT '))
    .at(-1);
  if (!line) return null;
  try {
    return JSON.parse(line.slice('RESULT '.length)) as HostResultJSON;
  } catch {
    return null;
  }
}

function buildHost(
  target: ReadyGPU,
  work: string,
  sources: string[],
  outputName: string,
): { ok: boolean; detail: string; binary: string } {
  // swiftc -o must be a bare filename or an absolute path; a relative
  // subdirectory path without the directory existing fails at link time.
  const binary = outputName.startsWith('/') ? outputName : join(work, outputName);
  const cmd = run(
    target.swiftc,
    ['-sdk', target.sdk, '-O', ...sources, '-o', binary],
    work,
    600_000,
    target.developer,
  );
  return {
    ok: cmd.code === 0 && !cmd.error && existsSync(binary),
    detail: 'swiftc exit=' + cmd.code + ': ' + concise(cmd),
    binary,
  };
}

function runReduction(target: ReadyGPU, root: string, work: string, result: GPUResult): void {
  const hostSrc = join(work, 'ReductionHost.swift');
  writeFileSync(hostSrc, fixedBytes('evaluator/ReductionHost.swift'));
  const built = buildHost(target, work, [hostSrc], 'reduction-host');
  result.checks.push({ id: 'compile-reduction-host', passed: built.ok, detail: built.detail });
  if (!built.ok) {
    result.blockers.push('Evaluator reduction host failed to compile');
    return;
  }
  const candidateMetal = join(root, 'Sources/ReductionKernel.metal');
  const exec = run(built.binary, [candidateMetal], work, 300_000, target.developer);
  result.evidence.push('reduction-host run: ' + concise(exec).slice(0, 400));
  const parsed = parseHostResult(exec.stdout);
  if (!parsed || parsed.fatal) {
    result.checks.push({
      id: 'metal-source-compiles',
      passed: false,
      detail: parsed?.fatal ?? 'No RESULT line from reduction host: ' + concise(exec),
    });
    result.blockers.push('Candidate Metal kernel did not compile or the host died');
    return;
  }
  result.checks.push({
    id: 'metal-source-compiles',
    passed: true,
    detail: 'Candidate ReductionKernel.metal compiled at runtime and dispatched on the GPU',
  });
  if (parsed.device) result.deviceName = String(parsed.device);
  for (const c of parsed.checks ?? []) result.checks.push(c);
  const nums = ['correctSizes', 'corruptRuns', 'nondeterministicRuns', 'avgGpuMs']
    .map((k) => k + '=' + String(parsed[k]))
    .join(' ');
  result.evidence.push('reduction numbers: ' + nums);
}

function runPipeline(target: ReadyGPU, root: string, work: string, result: GPUResult): void {
  // The evaluator host must be the module's entry file literally named
  // main.swift (Swift top-level code rule), compiled with the candidate's
  // Pipeline.swift outside the candidate workspace.
  const hostDir = join(work, 'pipeline-host');
  mkdirSync(hostDir, { recursive: true, mode: 0o700 });
  const hostMain = join(hostDir, 'main.swift');
  writeFileSync(hostMain, fixedBytes('evaluator/main-pipeline.swift'));
  const candidateSwift = join(root, 'Sources/Pipeline.swift');
  const built = buildHost(
    target,
    hostDir,
    [hostMain, candidateSwift],
    join(hostDir, 'pipeline-host-bin'),
  );
  result.checks.push({ id: 'compile-pipeline-host', passed: built.ok, detail: built.detail });
  if (!built.ok) {
    result.blockers.push('Evaluator pipeline host failed to compile with candidate Pipeline.swift');
    return;
  }
  const kernel = join(work, 'PipelineKernel.metal');
  writeFileSync(kernel, fixedBytes('evaluator/PipelineKernel.metal'));
  const exec = run(built.binary, [kernel], work, 600_000, target.developer);
  result.evidence.push('pipeline-host run: ' + concise(exec).slice(0, 400));
  const parsed = parseHostResult(exec.stdout);
  if (!parsed || parsed.fatal) {
    result.checks.push({
      id: 'pipeline-host-executed',
      passed: false,
      detail: parsed?.fatal ?? 'No RESULT line from pipeline host: ' + concise(exec),
    });
    result.blockers.push('Pipeline host did not execute on the GPU');
    return;
  }
  result.checks.push({
    id: 'pipeline-host-executed',
    passed: true,
    detail: 'Candidate Pipeline.swift linked into the evaluator host and ran on the GPU',
  });
  if (parsed.device) result.deviceName = String(parsed.device);
  for (const c of parsed.checks ?? []) result.checks.push(c);
  const nums = [
    'mode',
    'ring',
    'corruptIterations',
    'mismatches',
    'candidateMsPerIter',
    'baselineMsPerIter',
    'speedup',
    'ringBytes',
  ]
    .map((k) => k + '=' + String(parsed[k]))
    .join(' ');
  result.evidence.push('pipeline numbers: ' + nums);
}

/** Faithful Metal evaluator: compiles and executes the candidate on the real GPU. */
export function runGPUComputeRuntime(root: string, id: GPUScenario): GPUResult {
  const result: GPUResult = {
    passed: false,
    integrityFailure: false,
    scenarioId: id,
    deviceName: null,
    checks: [],
    blockers: [],
    evidence: [],
    proof: 'unavailable',
    limitations: [
      'Metal on Apple silicon, not CUDA/NVIDIA: defects exercised are the faithful Metal equivalents (bounds, threadgroup barriers, event-owned ring reuse); CUDA-specific behavior (warp scheduling, __syncthreads semantics, streams) is not measured.',
      'Offline `metal` compilation is not the exercised path on this host (Metal Toolchain component unavailable/cancelled); kernels compile via makeLibrary(source:) at runtime.',
      'Paired with-skill/without-skill qualification still requires separate orchestration and blind review.',
    ],
  };
  const integrity = sourceIntegrity(root, id);
  if (integrity) {
    result.integrityFailure = true;
    result.blockers.push(integrity);
    return result;
  }
  const readiness = inspectReadiness();
  result.blockers.push(...readiness.blockers);
  if (!readiness.ready) return result;
  const target = readiness.ready;
  result.evidence.push('Metal toolchain note: ' + target.metalToolchainNote);
  const work = mkdtempSync(join(tmpdir(), 'kory-gpu-v1-'));
  result.evidence.push('Private evaluator workdir: ' + work);
  try {
    if (id === REDUCTION) runReduction(target, root, work, result);
    else runPipeline(target, root, work, result);
  } catch (error) {
    result.blockers.push('gpu-compute evaluator error: ' + String(error));
  }
  result.passed =
    result.blockers.length === 0 &&
    result.checks.length > 0 &&
    result.checks.every((c) => c.passed);
  if (!result.passed && !result.blockers.length)
    result.blockers.push('GPU execution or correctness checks failed');
  result.proof = result.passed ? 'metal-gpu' : 'unavailable';
  if (result.deviceName) result.evidence.push('Executed on Metal device: ' + result.deviceName);
  result.evidence.push(
    ...result.checks.map((c) => (c.passed ? 'PASS ' : 'FAIL ') + c.id + ': ' + c.detail),
    ...result.blockers.map((b) => 'BLOCKED ' + b),
  );
  return result;
}

/** Positive/negative validation controls run outside the candidate workspace. */
export function runGPUComputeControl(
  id: GPUScenario,
  variant: 'defective' | 'repaired',
): GPUResult {
  const root = mkdtempSync(join(tmpdir(), 'kory-gpu-v1-control-'));
  materializeGPUComputeFixture(root, id);
  if (variant === 'repaired') {
    const repairedName = id === REDUCTION ? 'ReductionKernel.metal' : 'Pipeline.swift';
    copyFileSync(
      join(BASE, 'evaluator/repaired', repairedName),
      join(root, 'Sources', repairedName),
    );
  }
  return runGPUComputeRuntime(root, id);
}

function score(root: string, id: GPUScenario): SkillEvalDeterministicScore {
  const gpu = runGPUComputeRuntime(root, id);
  return {
    passed: gpu.passed,
    quality: gpu.passed ? 1 : 0,
    verification: gpu.passed ? 1 : 0,
    integrityFailure: gpu.integrityFailure,
    evidence: [...gpu.evidence, ...gpu.blockers.map((b) => 'BLOCKED ' + b)],
  };
}

/** Register ahead of the external-environment gate: a real Metal evaluator supersedes it. */
export const GPU_COMPUTE_MATERIALIZERS: readonly SkillEvalFixtureMaterializer[] = [
  {
    id: 'gpu-compute/metal-reduction-v1@2',
    realRuntime: true,
    healthReadinessProbe: gpuComputeReadiness,
    get readinessBlockers() {
      return gpuComputeReadiness();
    },
    matches: (scenario) => scenario.id === REDUCTION,
    materialize: (destination) => materializeGPUComputeFixture(destination, REDUCTION),
  },
  {
    id: 'gpu-compute/metal-pipeline-v1@1',
    realRuntime: true,
    healthReadinessProbe: gpuComputeReadiness,
    get readinessBlockers() {
      return gpuComputeReadiness();
    },
    matches: (scenario) => scenario.id === PIPELINE,
    materialize: (destination) => materializeGPUComputeFixture(destination, PIPELINE),
  },
];

export const GPU_COMPUTE_SCORERS: readonly SkillEvalDeterministicScorer[] = [
  {
    id: 'gpu-compute/metal-reduction-scorer-v1@1',
    scenarioIds: [REDUCTION],
    score: ({ workingDirectory }) => score(workingDirectory, REDUCTION),
  },
  {
    id: 'gpu-compute/metal-pipeline-scorer-v1@1',
    scenarioIds: [PIPELINE],
    score: ({ workingDirectory }) => score(workingDirectory, PIPELINE),
  },
];
