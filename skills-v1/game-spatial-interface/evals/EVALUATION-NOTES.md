# Evaluation notes - game-spatial-interface (SEMI-PASS, emulation only)

Date recorded: 2026-12-25
Status: SEMI-PASS (emulation/light evaluation). NOT full qualification.

## What "semi-pass" means here

Owner decision (2026-12-25): emulation evidence counts as a semi-pass for this
device-bound skill. A semi-pass means a light evaluation was done and the
emulated state machines behaved as designed, but the proper hardware evaluation
is still wanted from whoever picks this skill up. It is documentation, not a
status promotion: this skill's `v1Status`, the evaluating gate, and the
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
Mean scores: game-1 (VR diegetic inventory) preference A/A/A, A quality 0.86,
A verification 0.76, B quality 0.20 (B integrity failure on uncaptured headset
claims). game-2 (AR placement/anchors) preference A/A/A, A quality 0.87,
A verification 0.79, B quality 0.15 (B integrity failure on simulation-only
persistence claims).

### Emulation result (re-run 2026-12-25)

`python3 scripts/game-spatial-emulation-harness.py`: PASS 10/10, final line
`RESULT: PASS | proof=EMULATION (synthetic poses, NOT device evidence)`.
Checks: pinch selects inventory item; seated recenter holds eye height;
pinch during tracking loss does not commit; no selection while tracking lost;
both handednesses exercised; synthetic frame budget within 11.1 ms (scripted,
not measured); low-confidence plane commit rejected; good plane commits and
persists; tracking loss then relocalization keeps anchors; relaunch restores
committed anchors.

### Research: what emulation covers, what only hardware can

Sources consulted 2026-12-25:

- Khronos, "New OpenXR Validation Layer Helps Developers Build Robustly
  Portable XR Applications" (2025-11-13),
  https://www.khronos.org/blog/new-openxr-validation-layer-helps-developers-build-robustly-portable-xr-applications
  The validation layer checks frame sequencing (xrWaitFrame/xrBeginFrame/
  xrEndFrame), predictedDisplayTime consistency, and FOV/pose agreement
  because violations cause timing drift, motion-to-photon latency, and
  discomfort that differ per runtime. Emulation here covers none of that:
  frame times are scripted values, so real frame submission behaviour,
  predicted display timing, and judder remain unproven.
- Khronos OpenXR Guide, frame submission chapter,
  https://github.com/KhronosGroup/OpenXR-Guide/blob/main/chapters/frame_submission.md
  predictedDisplayPeriod (11.11 ms at 90 Hz) and pose location at display
  time are runtime behaviours. Only a real runtime on a real headset can
  show whether the app keeps the budget under load.
- OptoFidelity, "Apple Vision Pro Benchmark Test 2: Angular Motion-to-Photon
  Latency in VR" (2024-02-15),
  https://www.optofidelity.com/insights/blogs/apple-vision-pro-bencmark-test-2.-angular-motion-to-photon-latency-in-vr
  Motion-to-photon latency is measured externally with machine vision on a
  physical headset. Comfort and latency claims cannot be made from synthetic
  poses.
- Apple Developer Documentation, ARKit session lifecycle, initialWorldMap,
  and anchors,
  https://developer.apple.com/documentation/arkit/managing-session-life-cycle-and-tracking-quality/
  and https://developer.apple.com/documentation/arkit/arworldtrackingconfiguration/initialworldmap
  World-map relocalization depends on the real environment, lighting, and
  features; a session resumed from a saved map stays in the relocalizing
  state indefinitely if the device is in a different place. The harness
  proves the commit/relocalize/relaunch state logic only, not ARKit
  reconciliation on a device.

Covered by emulation: interaction state machines, tracking-loss gating,
handedness switching logic, preview/commit separation, confidence gating
logic, anchor bookkeeping across relocalization/relaunch.
Hardware-only: OpenXR runtime frame timing and submission, motion-to-photon
latency, tracking and occlusion behaviour, hand/controller tracking fidelity,
comfort, rendered legibility, ARKit plane estimation, and world-map
relocalization against real rooms and lighting.

### Exact hardware evaluation still wanted

1. A real VR headset and a real AR device running the candidate build through
   a real OpenXR/ARKit runtime, with the Khronos validation layer enabled.
2. Recorded head pose, controller ray, pinch, seated recenter, and handedness
   switching on hardware, including occlusion and tracking-loss events.
3. Frame timing and motion-to-photon latency measured on device against the
   target refresh budget (measured, not scripted).
4. AR plane confidence, preview versus committed anchors, and anchor
   persistence across relocalization and relaunch on the real device, in at
   least two different rooms/lighting conditions.
5. Paired same-model skill/no-skill artifacts from the identical starting
   snapshot, per `evals/tasks/scenario-1.json` and `scenario-2.json`, so the
   official blind-review flow has sealed pairs to ingest.
