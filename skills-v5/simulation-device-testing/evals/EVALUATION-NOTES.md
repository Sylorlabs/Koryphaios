# Evaluation notes - simulation-device-testing (SEMI-PASS, emulation only)

Date recorded: 2026-12-25
Status: SEMI-PASS (emulation/light evaluation). NOT full qualification.

## What "semi-pass" means here

Owner decision (2026-12-25): emulation evidence counts as a semi-pass for this
device-bound skill. A semi-pass means a light evaluation was done and the
emulated firmware logic behaved as designed, but the proper hardware
evaluation is still wanted from whoever picks this skill up. It is
documentation, not a status promotion: this skill's `v5Status`, the evaluating
gate, and the external-environment boundary entries are unchanged, and nothing
here claims physical-board or HITL evidence.

## What actually ran (emulation only)

Scorer: `backend/src/eval/skills/skill-eval-simulation-device-testing-runtime.ts`
with fixtures in `backend/src/eval/skills/fixtures/simulation-device-testing-v5/`
(`firmware.c`, `link.ld`, `trace.robot`). A Renode 1.16.1 run on the
`stm32f4_discovery-kit` platform executed the scenario-1 UART trace against
bare-metal Cortex-M4 firmware built with `arm-none-eabi-gcc` in the Lima guest
`kory-desktop-eval`:

- trace oracle checks: 20 valid frames commit, one CRC-corrupt frame is
  rejected, silence enters the degraded state, recovery happens only after
  3 consecutive valid frames, and a negative-control firmware that commits
  corrupt frames fails the same trace.
- The scorer output always reports `passed: false` with BLOCKED lines. That
  is deliberate: emulation success never qualifies either scenario.
- Scenario 2 was probed separately with PX4 SITL (`px4io/px4-sitl:v1.18.0-arm64`
  under Colima; no v1.16 image tag exists). SITL is simulation only, pinned to
  the wrong PX4 version for the fixture, and cannot satisfy the HITL
  requirement, so it is not scored evidence.
- No physical STM32F4 Discovery board and no real flight controller were
  attached, so there is no cross-level diff.

## What a proper evaluation still requires

If you are seeing this note and have the hardware, please run the full
evaluation from `evals/tasks/scenario-1.json` and `scenario-2.json` and record
it as new evidence (do not edit this note into a pass claim):

Scenario 1, physical half:

1. A physical STM32F4 Discovery (`stm32f4_disco`) board with recorded
   board/revision identity, running the same firmware image (record its
   SHA-256) and the same logical UART trace as the Renode run.
2. Machine-readable physical serial/state traces plus the Renode trace diffed
   against the predeclared oracle and tolerance; preserve any divergence.
3. Explicit proof boundary: a Renode pass does not prove analog UART
   electrical behavior, physical clock tolerance, brownout, or board power
   behavior.

Scenario 2, HITL half:

1. A real PX4 v1.16 flight controller with recorded model/revision/serial and
   a parameter snapshot including HIL mode.
2. Before any fault injection, proof from the fixture interlock and controller
   configuration that motors/actuators cannot energize (actuator-power
   isolation). No HITL run without that preflight evidence.
3. Matched SITL and HITL runs of the same GPS-outage stimulus, with ULog and
   MAVLink/event artifacts from both, compared by property and injection
   point, divergence preserved.
4. Paired same-model skill/no-skill artifacts for both scenarios.

Until that exists, keep every claim about this skill labelled emulation only.
