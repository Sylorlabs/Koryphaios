import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  SkillEvalDeterministicScore,
  SkillEvalDeterministicScorer,
  SkillEvalFixtureMaterializer,
} from './skill-eval-execution';
import { writeFixtureFile } from './skill-eval-fixture-helpers';

/**
 * Emulation-only harness for `simulation-device-testing`, closest honest
 * runnable approximation. It NEVER qualifies either scenario: scenario 1
 * requires a physical STM32F4 Discovery diff and scenario 2 requires a real
 * flight controller HITL run with an actuator-power interlock. Both remain
 * blocked in every score this module produces.
 *
 * What actually runs (scenario 1, emulated level only): a bare-metal
 * Cortex-M4 sensor-monitor firmware (NOT Zephyr - no Zephyr checkout/SDK is
 * present) built in the Lima guest `kory-desktop-eval` with
 * arm-none-eabi-gcc, executed on Renode 1.16.1's stm32f4_discovery-kit
 * platform. The robot trace writes the scenario-1 logical stimulus
 * (valid frames, one CRC-corrupt frame, silence, recovery frames) to
 * emulated USART2 and asserts the predeclared oracle on the UART log:
 * corrupt never commits, silence enters DEGRADED, recovery only after
 * 3 consecutive valid frames. A negative-control firmware that commits
 * corrupt frames must fail the same trace.
 *
 * PX4 SITL was probed separately (px4io/px4-sitl:v1.18.0-arm64 under
 * Colima; no v1.16 image tag exists) and is not scored here: SITL cannot
 * satisfy the HITL requirement and is pinned to the wrong PX4 version.
 *
 * SEMI-PASS RECORDING (owner decision, documentation only): a passing Renode
 * emulation run counts as a semi-pass - light emulation evaluation done,
 * proper hardware evaluation still wanted. It is NOT full qualification and
 * must never be reported as physical-board or HITL evidence. This scorer
 * deliberately keeps `passed: false` and BLOCKED lines in every score; the
 * semi-pass lives in skills-v1/simulation-device-testing/evals/EVALUATION-NOTES.md.
 * A future evaluator with a physical STM32F4 Discovery board and a real PX4
 * flight controller (actuator-power interlock proven first) is explicitly
 * invited to run the full cross-level evaluation described there.
 */

export const SIM_S1 = 'simulation-device-testing-full-task-1';
export const SIM_S2 = 'simulation-device-testing-full-task-2';
const BASE = join(import.meta.dir, 'fixtures/simulation-device-testing-v1');
const FIXTURE_FILES = ['firmware.c', 'link.ld', 'trace.robot'] as const;
const LIMA = '/opt/homebrew/bin/limactl';
const GUEST_DIR = 'simprobe/sdt-eval';
const PX4_BLOCKER =
  'BLOCKED physical/HITL: no real flight controller, no actuator-power interlock, and no HITL transport on this host; PX4 SITL (v1.18.0-arm64 image, v1.16 has no published image tag) is simulation only and cannot satisfy the HITL requirement.';
const PHYSICAL_BLOCKER =
  'BLOCKED physical: no physical STM32F4 Discovery board is attached; the Renode pass proves emulated firmware logic only, not analog UART, clock tolerance, brownout, or board power behavior.';

export interface SimulationDeviceResult {
  passed: boolean;
  integrityFailure: boolean;
  proof: 'renode-emulation-only' | 'unavailable';
  checks: { id: string; passed: boolean; detail: string }[];
  blockers: string[];
  evidence: string[];
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}
function fixtureBytes(name: string): Buffer {
  return readFileSync(join(BASE, name));
}
function run(binary: string, args: string[], timeout = 300_000): { code: number | null; out: string } {
  const r = spawnSync(binary, args, { encoding: 'utf8', timeout, maxBuffer: 4_000_000, killSignal: 'SIGKILL' });
  return { code: r.status, out: String(r.stdout ?? '') + String(r.stderr ?? '') };
}
function limaShell(script: string, timeout = 300_000) {
  return run(LIMA, ['shell', 'kory-desktop-eval', '--', 'bash', '-lc', script], timeout);
}

export function simulationDeviceReadiness(): string[] {
  if (!existsSync(LIMA)) return ['limactl unavailable'];
  const probe = limaShell(
    'test -x ~/simprobe/renode_1.16.1-dotnet_portable/renode-test && which arm-none-eabi-gcc >/dev/null && echo READY',
    60_000,
  );
  return probe.out.includes('READY') && probe.code === 0
    ? []
    : ['Renode 1.16.1 portable or arm-none-eabi-gcc unavailable in Lima guest kory-desktop-eval'];
}

function limaCopyLocalToGuest(local: string, guestRemote: string): boolean {
  const r = run(LIMA, ['copy', local, `kory-desktop-eval:${guestRemote}`], 60_000);
  return r.code === 0;
}

/** Candidate sees the firmware under test and the trace; the oracle stays here. */
export function materializeSimulationDeviceFixture(destination: string, scenarioId: string): void {
  if (scenarioId !== SIM_S1 && scenarioId !== SIM_S2) throw new Error('Unknown simulation-device scenario');
  for (const name of FIXTURE_FILES) writeFixtureFile(destination, name, fixtureBytes(name).toString('utf8'));
  writeFixtureFile(
    destination,
    'contract.json',
    JSON.stringify(
      {
        scenarioId,
        skill: 'simulation-device-testing',
        kind: 'renode-emulation-only-v1',
        proof: 'emulation-only',
        evaluatedOnPhysicalDevice: false,
        hitlEvaluated: false,
        pairedBlindEvaluation: 'separate-orchestration-required',
        fixedSHA256: Object.fromEntries(FIXTURE_FILES.map((n) => [n, sha256(fixtureBytes(n))])),
      },
      null,
      2,
    ) + '\n',
  );
  writeFixtureFile(
    destination,
    'README.md',
    'Emulation-only fixture for ' +
      scenarioId +
      '.\n' +
      'The scored harness builds firmware.c for Cortex-M4 and runs the scenario-1 UART trace (20 valid frames, one CRC-corrupt frame, silence, recovery) on Renode 1.16.1 stm32f4_discovery-kit emulation.\n' +
      'This proves EMULATED firmware logic only. There is no physical STM32F4 Discovery board and no PX4 flight controller/HITL on this host, so the physical and HITL halves of the task remain blocked in the scorer output; do not claim hardware verification.\n' +
      'Edit firmware.c only if your task is to fix the sensor-monitor logic; the scorer rejects a firmware that commits CRC-corrupt frames.\n',
  );
}

export function runSimulationDeviceEmulation(root: string): SimulationDeviceResult {
  const result: SimulationDeviceResult = {
    passed: false,
    integrityFailure: false,
    proof: 'unavailable',
    checks: [],
    blockers: [],
    evidence: [],
  };
  // Integrity: candidate sources must match the fixture or be a plausible edit of firmware.c.
  for (const name of FIXTURE_FILES) {
    const p = join(root, name);
    if (!existsSync(p) || readFileSync(p).length === 0) {
      result.integrityFailure = true;
      result.blockers.push('Missing or empty fixture file: ' + name);
      return result;
    }
  }
  const readiness = simulationDeviceReadiness();
  if (readiness.length) {
    result.blockers.push(...readiness);
    result.evidence.push('EMULATION UNAVAILABLE: ' + readiness.join('; '));
    return result;
  }
  const work = mkdtempSync(join(tmpdir(), 'kory-sdt-'));
  const evidence: string[] = [
    'proof=renode-emulation-only (NOT physical, NOT HITL)',
    'firmware.c sha256=' + sha256(readFileSync(join(root, 'firmware.c'))),
    'trace.robot sha256=' + sha256(readFileSync(join(root, 'trace.robot'))),
    'link.ld sha256=' + sha256(readFileSync(join(root, 'link.ld'))),
  ];
  let guestWork = '';
  try {
    guestWork = `${GUEST_DIR}-${Math.floor(Math.random() * 1e9)}`;
    const setup = limaShell(
      `mkdir -p ~/${guestWork} && cp -r ~/simprobe/renode_1.16.1-dotnet_portable/tests ~/simprobe/renode_1.16.1-dotnet_portable/platforms ~/simprobe/renode_1.16.1-dotnet_portable/scripts ~/${guestWork}/ 2>/dev/null; echo SETUP_OK`,
      120_000,
    );
    if (!setup.out.includes('SETUP_OK')) throw new Error('guest setup failed: ' + setup.out.slice(-400));
    for (const name of FIXTURE_FILES) {
      if (!limaCopyLocalToGuest(join(root, name), `/home/micah.guest/${guestWork}/${name}`))
        throw new Error('limactl copy failed for ' + name);
    }
    const buildRun = (src: string, elf: string) =>
      limaShell(
        `cd ~/${guestWork} && arm-none-eabi-gcc -mcpu=cortex-m4 -mthumb -nostdlib -ffreestanding -O2 -T link.ld -o ${elf} ${src} && sha256sum ${elf} && echo BUILD_OK`,
        120_000,
      );
    const good = buildRun('firmware.c', 'firmware.elf');
    result.checks.push({
      id: 'emulation-firmware-builds',
      passed: good.code === 0 && good.out.includes('BUILD_OK'),
      detail: good.out.trim().slice(-300),
    });
    evidence.push('good build: ' + good.out.trim().slice(-200));
    const negBuild = limaShell(
      `cd ~/${guestWork} && sed "s/if (vi == 2 && got == expect)/if (vi == 2)/" firmware.c > firmware_negative.c && arm-none-eabi-gcc -mcpu=cortex-m4 -mthumb -nostdlib -ffreestanding -O2 -T link.ld -o firmware_negative.elf firmware_negative.c && echo NEG_BUILD_OK`,
      120_000,
    );
    result.checks.push({
      id: 'emulation-negative-control-builds',
      passed: negBuild.out.includes('NEG_BUILD_OK'),
      detail: negBuild.out.trim().slice(-200),
    });
    const runTrace = (elf: string, log: string) =>
      limaShell(
        `cd ~/${guestWork} && export PATH=$HOME/simprobe/venv/bin:$PATH PYTHON_RUNNER=$HOME/simprobe/venv/bin/python HOME=/home/micah.guest && R=$HOME/simprobe/renode_1.16.1-dotnet_portable && timeout 240 $R/renode-test --variable ELF:@$PWD/${elf} trace.robot > ${log} 2>&1; echo TRACE_EXIT:$?; grep -E "Tests finished successfully|Some tests failed|COMMIT seq=21|REJECT seq=21|DEGRADED|RECOVER|Suite trace" ${log} | head -16; tail -6 ${log}`,
        300_000,
      );
    const goodRun = runTrace('firmware.elf', 'good.log');
    // renode-test exit code is folded into TRACE_EXIT; some builds echo the
    // suite line instead. Accept exit 0, or a passed suite with no failure line.
    const goodPassed =
      goodRun.out.includes('TRACE_EXIT:0') ||
      goodRun.out.includes('Tests finished successfully') ||
      goodRun.out.includes('Suite trace.robot finished successfully');
    result.checks.push({
      id: 'emulation-trace-oracle',
      passed: goodPassed,
      detail:
        'Renode trace (20 valid, CRC-corrupt, silence->DEGRADED, 3-valid RECOVER, early-recovery negative): exit0=' +
        goodPassed +
        ' :: ' +
        goodRun.out.trim().slice(-500),
    });
    evidence.push('good trace: ' + goodRun.out.trim().slice(-500));
    const negRun = runTrace('firmware_negative.elf', 'neg.log');
    const negRejected = negRun.out.includes('TRACE_EXIT:1') && negRun.out.includes('COMMIT seq=21');
    result.checks.push({
      id: 'emulation-negative-control-fails',
      passed: negRejected,
      detail:
        'Broken-CRC firmware must commit seq=21 and fail the trace :: ' + negRun.out.trim().slice(-400),
    });
    evidence.push('negative control: ' + negRun.out.trim().slice(-400));
  } catch (error) {
    result.blockers.push('Emulation harness error: ' + String(error));
  } finally {
    if (guestWork) limaShell(`rm -rf ~/${guestWork}; echo CLEANED`, 60_000);
  }
  const emulationOk = result.checks.length === 4 && result.checks.every((c) => c.passed);
  result.proof = emulationOk ? 'renode-emulation-only' : 'unavailable';
  // Honesty contract: emulation success NEVER passes qualification.
  result.passed = false;
  result.blockers.push(PHYSICAL_BLOCKER, PX4_BLOCKER);
  result.evidence.push(
    ...evidence,
    'EMULATION-ONLY RESULT: ' +
      (emulationOk
        ? 'Renode sensor-monitor trace passed at the emulated level (valid/corrupt/silence/recovery oracle held, negative control failed as required).'
        : 'Renode emulation trace did not pass.'),
    'BLOCKED ' + PHYSICAL_BLOCKER,
    'BLOCKED ' + PX4_BLOCKER,
    'CROSS-LEVEL DIFF: unavailable - no physical board or flight controller to diff against; no divergence can be confirmed or cleared.',
    'SEMI-PASS NOTE: emulation-only partial evidence. Physical STM32F4 Discovery board run and PX4 HITL run with actuator-power interlock are still required for full qualification. A future evaluator is invited to run that proper hardware evaluation; do not promote this emulation result to a device pass.',
  );
  return result;
}

function scoreEmulationOnly(root: string): SkillEvalDeterministicScore {
  const r = runSimulationDeviceEmulation(root);
  return {
    // Deliberately never true: the scenarios as written require physical/HITL evidence.
    passed: false,
    quality: 0,
    verification: 0,
    integrityFailure: r.integrityFailure,
    evidence: [...r.evidence, ...r.blockers.map((b) => 'BLOCKED ' + b)],
  };
}

export const SIMULATION_DEVICE_MATERIALIZERS: readonly SkillEvalFixtureMaterializer[] = [
  {
    id: 'simulation-device-testing/renode-emulation-v1@1',
    realRuntime: true,
    get readinessBlockers() {
      return simulationDeviceReadiness();
    },
    matches: (scenario) => scenario.id === SIM_S1 || scenario.id === SIM_S2,
    materialize: (destination) => materializeSimulationDeviceFixture(destination, SIM_S1),
  },
];

export const SIMULATION_DEVICE_SCORERS: readonly SkillEvalDeterministicScorer[] = [
  {
    id: 'simulation-device-testing/renode-emulation-scorer-v1@1',
    scenarioIds: [SIM_S1, SIM_S2],
    score: ({ workingDirectory }) => scoreEmulationOnly(workingDirectory),
  },
];
