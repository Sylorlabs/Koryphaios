---
name: game-development
description: Engineer game systems around simulation, input, timing, state, content, save/load, networking, performance, tooling, and player experience. Use when the request specifically requires game development, gameplay system, game engine, game loop.
---

# Game Development

## Responsibility

Separate deterministic simulation, presentation, input mapping, physics, AI, animation, audio, content data, save state, online authority, and tooling. Define fixed/variable timestep behavior, pause/interruption, entity lifecycle, serialization/versioning, and frame budgets before adding mechanics.

Verification focus: Exercise low/high frame rates, pause/resume, controller/input changes, save/load/version migration, long sessions, scene transitions, network loss if relevant, and representative target hardware performance.

Failure boundaries: Do not tie simulation correctness to render frame rate, hide game rules in presentation scripts, serialize unstable runtime pointers, or optimize only an empty test scene.

## Hierarchy and routing

- Broader skills: implementation.
- No narrower bundled child is declared.
- Required skills: verification, performance-verification.

## Own state and time

Separate authoritative game state from its visual presentation. Define when input is sampled, when simulation advances, and which clock governs cooldowns, physics, animation, and network reconciliation. Choose fixed ticks, interpolation, or another supported scheme from the game's consistency and latency requirements; interpolation improves presentation but may add latency and does not repair incorrect simulation.

Give entities explicit creation, destruction, and ownership rules. Persist stable identities and versioned state rather than addresses or engine objects. Exercise save migration, interrupted writes, missing content, scene transitions, and resume behavior when those contracts exist.

For online play, identify the authority for each consequential state change and handle delayed, duplicate, rejected, and reordered inputs. Do not assume local physics ticks align with network snapshots or that a smooth animation proves agreement between peers.

Test low and high render rates against the same gameplay behavior, plus pause, focus loss, controller changes, long sessions, and representative load on target hardware. Measure frame cost, memory, responsiveness, and player facing failure or recovery. Preserve the existing engine and content workflow unless the task justifies changing them; this skill is not a mandate for a new entity system or a particular engine.

## Workflow

1. **Name the authoritative layers.** List what simulation owns (rules, physics state, AI decisions), what presentation owns (rendering, animation, audio), and what input owns (sampling and mapping). No rule lives only in a presentation script.
2. **Fix the clock contract.** Choose fixed simulation ticks, variable steps, or interpolation from the consistency and latency the game needs, and state which clock governs cooldowns, physics, animation, and network reconciliation.
3. **Define entity and save contracts.** Stable identities, explicit creation/destruction ownership, versioned serialized state with no runtime pointers, and a migration path for older saves.
4. **Decide online authority per state change.** For each consequential change, name who is authoritative and how delayed, duplicate, rejected, and reordered inputs are handled.
5. **Budget before mechanics.** Frame budget, memory budget, and target hardware class are inputs to design, not cleanup tasks after features land.

## Worked example

Situation: a platformer character moves differently at 30 fps and 144 fps.

- Diagnosis path: the simulation step reads render delta time, so physics distance per real second changes with frame rate. Move simulation to fixed ticks driven by an accumulator, interpolate rendering between ticks, and sample input once per tick.
- Evidence: run the same scripted input sequence at forced 30 fps and 144 fps, record position-over-time traces, and confirm they match within interpolation tolerance. Then pause mid-jump, resume, save and load mid-jump, and confirm the trajectory continues identically.
- Regression guard: a headless simulation test replays the input sequence and asserts the final state, independent of render rate.

## Common rationalizations

| Excuse | Reality and correction |
|---|---|
| "It feels fine on my machine" | Frame-rate-dependent bugs hide at one refresh rate. Test low and high render rates against the same scripted input and compare traces. |
| "The animation looks smooth, so peers agree" | Smooth presentation proves nothing about remote state. Reconcile snapshots against the authoritative state and count rejected or reordered inputs. |
| "I will serialize the whole object graph" | Runtime pointers and engine objects are not stable save data. Persist versioned, stable identities and test migration from the oldest supported save. |
| "I optimized the empty test scene" | An empty scene measures nothing representative. Profile representative content, entity counts, and load on target hardware class. |
| "Pause is just stopping the loop" | Pause, focus loss, and interruption must freeze simulation state coherently. Test pause and resume mid-action, not only at rest. |

## Verification checklist

- [ ] Simulation, presentation, and input ownership are separated and no game rule lives only in presentation code.
- [ ] The timestep scheme and governing clocks are stated and exercised at low and high frame rates with identical inputs.
- [ ] Save/load, version migration, interrupted write, and missing-content paths were exercised where those contracts exist.
- [ ] Online authority, and delayed, duplicate, rejected, and reordered input handling, are defined and tested if networking is in scope.
- [ ] Frame cost, memory, and responsiveness were measured on representative content and target hardware class, including a long session.
- [ ] Pause, focus loss, controller change, and scene transition recovery were exercised.
- [ ] Malformed or partial input returns a safe `hit: false` result with no simulated hit; missing target coordinates or radius are never defaulted to zero in a way that can manufacture hits.

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
