# Evaluation notes - game-spatial-interface (SEMI-PASS, emulation only)

Date recorded: 2026-12-25
Status: SEMI-PASS (emulation/light evaluation). NOT full qualification.

## What "semi-pass" means here

Owner decision (2026-12-25): emulation evidence counts as a semi-pass for this
device-bound skill. A semi-pass means a light evaluation was done and the
emulated state machines behaved as designed, but the proper hardware evaluation
is still wanted from whoever picks this skill up. It is documentation, not a
status promotion: this skill's `v5Status`, the evaluating gate, and the
external-environment boundary entries are unchanged, and nothing here claims
headset or device evidence.

## What actually ran (emulation only)

Harness: `scripts/game-spatial-emulation-harness.py` (run 2026-12-25).

- Deterministic synthetic-pose replay, both scenarios, 10 checks, all passed,
  exit code 0. No OpenXR runtime, headset, or ARKit was involved.
- Scenario 1 (VR diegetic inventory): controller-ray pinch selects an inventory
  item, seated recenter holds eye height at the seated value, both
  handednesses exercised, a pinch during synthetic tracking loss does not
  commit a selection, and synthetic frame times stay within the 11.1 ms
  (90 Hz) budget. Frame times here are scripted values, not measured device
  timing.
- Scenario 2 (AR placement): a low-confidence plane commit is rejected, a
  good-confidence commit persists, tracking loss followed by relocalization
  keeps committed anchors, and a relaunch restores committed anchors.
- Earlier probing also ran Monado's simulated OpenXR driver inside a Lima
  guest; that is background context only and is not claimed as device evidence
  in this note.

Command to reproduce:

```sh
python3 scripts/game-spatial-emulation-harness.py
```

Expected: JSON with `"passed": true` and a final line starting with
`RESULT: PASS | proof=EMULATION`.

## What a proper evaluation still requires

If you are seeing this note and can run the real thing, please do the proper
hardware evaluation and record it as new evidence (do not edit this note into
a pass claim):

1. A real target headset (plus a real AR device for scenario 2) running the
   candidate build through a real OpenXR / ARKit runtime.
2. Recorded head pose, controller ray, hand pinch, seated recenter, and
   left/right handedness switching on that hardware, including occlusion and
   tracking-loss events.
3. Frame timing measured on device against the target headset refresh budget.
4. AR plane confidence, preview versus committed anchor behavior, anchor
   persistence across relocalization and app relaunch, on the real device.
5. Paired same-model skill/no-skill artifacts from the identical starting
   snapshot, per `evals/tasks/scenario-1.json` and `scenario-2.json`.

Until that exists, keep every claim about this skill labelled emulation or
simulation only.
