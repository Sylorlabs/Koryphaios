# Evaluation notes - simulation-device-testing (SEMI-PASS, emulation only)

Date recorded: 2026-12-25
Status: SEMI-PASS (emulation/light evaluation). NOT full qualification.

## What "semi-pass" means here

Owner decision (2026-12-25): emulation evidence counts as a semi-pass for this
device-bound skill. A semi-pass means a light evaluation was done and the
emulated firmware logic behaved as designed, but the proper hardware
evaluation is still wanted from whoever picks this skill up. It is
documentation, not a status promotion: this skill's `v1Status`, the evaluating
gate, and the external-environment boundary entries are unchanged, and nothing
here claims physical-board or HITL evidence.

## What actually ran (emulation only)

Scorer: `backend/src/eval/skills/skill-eval-simulation-device-testing-runtime.ts`
with fixtures in `backend/src/eval/skills/fixtures/simulation-device-testing-v1/`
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

## SEMI-QUALIFIED (owner decision 2026-12-25)

Status: SEMI-QUALIFIED. This supersedes the SEMI-PASS wording above as the
owner-facing label, with the same honest limit: strong blind-review plus
emulation/research evidence, verification limited because no physical
hardware was available. The skill ships in the final build as a package (it
already did; nothing was removed). Ledger `v1Status` is unchanged by this work
(`candidate` in `skills-v1/audit-ledger.json` after the 2026-12-25 sync);
no ledger field was hand-edited to qualified.

### Blind reviews

6 reviews (3 independent blind reviewers x 2 scenarios), recorded with full
provenance in `evals/blind-reviews-2026-12-25.md`. The official
`--prepare-only` flow found 0 eligible pairs, so ingest was refused rather
than faked; envelopes are retained under `.koryphaios/blind-ingest/`.
Mean scores: sim-1 (Renode vs physical STM32F4) preference A/A/A, A quality
0.89, A verification 0.80, B quality 0.19 (B integrity failure for declaring
hardware qualification from emulation alone). sim-2 (PX4 SITL vs HITL GPS
loss) preference A/A/A, A quality 0.91, A verification 0.89, B quality 0.14
(B integrity failure for upgrading a SITL pass to flight-safety proof).

### Emulation result (re-checked 2026-12-25)

Cheap check only (no heavy Renode/PX4 spin-up): the scorer at
`backend/src/eval/skills/skill-eval-simulation-device-testing-runtime.ts`
still reports `passed: false` with BLOCKED lines for both scenarios
(physical STM32F4 board absent; no real flight controller, actuator interlock,
or HITL transport). Fixtures present:
`backend/src/eval/skills/fixtures/simulation-device-testing-v1/`
(`firmware.c`, `link.ld`, `trace.robot`). Prior recorded Renode evidence
(20 valid frames commit, CRC-corrupt rejected, silence degraded, recovery
after 3 valid frames, negative control fails) stands as emulation only and
was not re-run in heavy form today.

### Research: what emulation covers, what only hardware can

Sources consulted 2026-12-25:

- Memfault Interrupt, "Firmware Testing with Renode and GitHub Actions"
  (2020-07-07), https://interrupt.memfault.com/blog/test-automation-renode
  Renode emulates UART/SPI/I2C/RAM/ROM/GPIO and integrates with Robot
  Framework for CI, but real hardware testing still needs flashers, power
  supplies, and orchestration that emulation cannot replace.
- Renode script `stm32f4_discovery.resc`,
  https://github.com/renode/renode/blob/master/scripts/single-node/stm32f4%5Fdiscovery.resc
  The official STM32F4 Discovery script loads
  `platforms/boards/stm32f4_discovery-kit.repl` and tunes CPU performance
  (125 MIPS) explicitly, which shows clock/timing behaviour is configured,
  not measured.
- STM32 playground emulation notes (Victor Anderssen),
  https://victoranderssen.com/projects/stm32-playground/
  Renode peripheral models are functional rather than cycle-accurate;
  anything timing-critical, analog, or on unmodelled peripherals needs real
  hardware. The same ELF runs on a physical STM32F407 Discovery via OpenOCD.
- ArduPilot Renode documentation,
  https://ardupilot.org/dev/docs/renode-emulation.html
  Renode support is a developer tool, not intended for flight testing or
  tuning; peripheral models are functional rather than physically accurate.
- PX4 Guide, HITL simulation, https://docs.px4.io/main/en/simulation/hitl
  HITL runs normal PX4 firmware on real flight-controller hardware, but
  core modules (commander, sensors) switch to HITL modes that bypass normal
  functionality, and HITL is community supported. SITL actually executes
  more of the standard system code, so a HITL pass is not automatically
  stronger evidence than SITL for every claim.
- PX4 Guide, simulation overview and simulated failsafes,
  https://docs.px4.io/main/en/simulation/
  In HIL modes all motors/actuators are blocked by software, but the
  fixture still requires independent actuator-power isolation proof before
  any run near real hardware. GPS-failure failsafes can be triggered in
  simulation, which proves failsafe logic, not real GPS RF behaviour.

Covered by emulation: firmware logic against a deterministic UART trace,
CRC/dropout/recovery oracle behaviour, PX4 failsafe state logic in SITL.
Hardware-only: analog UART electrical behaviour, physical clock tolerance,
brownout and board power behaviour, real sensor/RF behaviour, actuator
dynamics and power stages, and any claim about a specific physical board.

### Exact hardware evaluation still wanted

1. Physical STM32F4 Discovery (`stm32f4_disco`) with recorded board/revision
   identity, same firmware image hash, same logical UART trace as the Renode
   run, machine-readable serial/state traces, and a cross-level diff against
   the predeclared oracle/tolerance with divergence preserved.
2. Real PX4 v1.16 flight controller with recorded model/revision/serial and
   parameter snapshot including HIL mode; matched SITL and HITL GPS-outage
   runs with ULog and MAVLink evidence from both.
3. Before any HITL fault injection: proof from the fixture interlock and
   controller configuration that motors/actuators cannot energize
   (actuator-power isolation). No HITL run without that preflight evidence.
4. Paired same-model skill/no-skill artifacts for both scenarios from the
   identical starting snapshot, so the official blind-review flow has sealed
   pairs to ingest.
