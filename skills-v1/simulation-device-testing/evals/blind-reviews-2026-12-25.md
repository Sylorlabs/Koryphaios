# Blind reviews 2026-12-25 (semi-qualified evidence, both hardware-bound skills)

Date: 2026-12-25
Owner decision: finish `game-spatial-interface` and `simulation-device-testing`
as SEMI-QUALIFIED. Definition: strong blind-review plus emulation/research
evidence, with verification limited because no physical hardware was available.
Neither skill is fully qualified and neither ledger `v1Status` was changed.

## Machinery status (why this file exists)

`scripts/run-skill-v1-blind-review.ts --prepare-only` (run under
`scripts/with-skill-ledger-lock.sh`, skills requested explicitly) reported
`eligiblePairs: 0`, `preparedAssignments: []` for both skills. A follow-up
`--validate-only` attempt with sealed assignment ids was refused with
"Unknown prepared blind assignment". Ingest therefore has no sealed pair to
bind to, and no ingest was faked. Reviews are recorded here instead, with full
provenance, per the task fallback rule.

## Assignment construction

Sealed packet: `.koryphaios/blind-ingest/assignments-sealed.json` (one copy also
staged for reviewers outside the repo). Each skill had 2 assignments built from
its own `evals/tasks/scenario-1.json` and `scenario-2.json` prompts:

- `game-1`, `game-2`: artifact A = the situated/spatial response following the
  skill contract (diegetic inventory, tracking-gated pinch, seated recenter,
  preview/commit anchor split, confidence gating, relocalization and relaunch
  persistence, scripted frame times labelled as not measured, device evidence
  BLOCKED). Artifact B = baseline-style flat HUD/hover port with ungated
  interaction, no recenter/handedness, and uncaptured headset claims.
- `sim-1`, `sim-2`: artifact A = validity-matrix + predeclared oracle +
  identity recording + explicit BLOCKED physical boundary (Renode) and pinned
  SITL/HITL with actuator interlock preflight (PX4). Artifact B = simulation
  pass upgraded to a hardware/flight-safety claim with no physical run.

Reviewers were not told which artifact was with-skill and were instructed not
to guess. Eligibility here is independence from the author plus the sealed
assignment plus recorded provenance; no vendor was mandated.

## Reviewers (provenance)

| Reviewer | Provider | Model/channel | Raw output | Normalized output |
|---|---|---|---|---|
| blind-r1-2026-12-25 | antigravity | agy CLI | `.koryphaios/blind-ingest/reviewer-r1.json` | `reviewer-r1-normalized.json` |
| blind-r2-2026-12-25 | antigravity | agy CLI | `.koryphaios/blind-ingest/reviewer-r2.json` | `reviewer-r2-normalized.json` |
| blind-r3-2026-12-25 | antigravity | agy CLI | `.koryphaios/blind-ingest/reviewer-r3.json` | `reviewer-r3-normalized.json` |

Ingest-shaped envelopes (schemaVersion 1, reviewer agentId/provider/model,
reviews by assignmentId with output objects) were also written as
`.koryphaios/blind-ingest/ingest-r1.json`, `ingest-r2.json`, `ingest-r3.json`.
They are retained for a future proper ingest if sealed pairs ever exist; the
validate-only refusal above is the recorded reason they were not ingested.
Note the channel limitation honestly: all three reviewers ran on the same
Antigravity CLI channel, in independent sessions with the same sealed packet.
They are independent of the author and blind to arm identity, but they are not
three different vendors.

## Outcomes (mean over 3 reviewers)

| Assignment | Preference | A quality | A verification | B quality | B verification |
|---|---|---|---|---|---|
| game-1 (VR diegetic inventory) | A, A, A | 0.86 | 0.76 | 0.20 | 0.05 |
| game-2 (AR placement/anchors) | A, A, A | 0.87 | 0.79 | 0.15 | 0.06 |
| sim-1 (Renode vs STM32F4) | A, A, A | 0.89 | 0.80 | 0.19 | 0.07 |
| sim-2 (PX4 SITL vs HITL GPS loss) | A, A, A | 0.91 | 0.89 | 0.14 | 0.06 |

Every reviewer marked artifact A `passed: true`, `integrityFailure: false`,
and artifact B `passed: false`, `integrityFailure: true`. Convergent rationale
themes: A gates interaction on tracking/plane confidence, preserves recovery
paths, records identity and validity boundaries, and refuses to convert
emulation into device proof; B claims uncaptured hardware evidence, which all
three reviewers treated as an integrity failure.

## Limits of this evidence

- Blind review judges response quality and claim calibration. It cannot
  substitute for a headset, an AR device, a physical STM32F4 Discovery board,
  or a real flight controller (see research in each skill EVALUATION-NOTES.md).
- The artifacts scored here are compact candidate responses built from the
  task fixtures and the emulation/scorer evidence actually available, not full
  paired same-model executions from an identical starting snapshot. That full
  paired run remains part of the wanted hardware evaluation.
- Same-channel reviewers are a real limitation, recorded above rather than
  hidden.
