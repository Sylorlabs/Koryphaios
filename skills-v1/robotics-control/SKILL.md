---
name: robotics-control
description: Engineer robotics systems around sensing, estimation, planning, control, timing, safety, calibration, simulation, and physical verification. Use when the request specifically requires robotics, robot control, motion planning, sensor fusion robot.
---

# Robotics Control

## Responsibility

Define physical plant, coordinate frames, sensors/actuators, rates/latencies, calibration, estimator state, planner constraints, controller limits, safety interlocks, and human/environment interaction. Separate perception uncertainty from control authority and keep commands bounded by physical limits.

Verification focus: Progress from deterministic simulation to hardware-in-loop and controlled physical tests, measuring tracking error, stability, timing, saturation, sensor dropout, emergency stop, localization loss, and recovery under safe bounds.

Failure boundaries: Do not tune controllers from one trajectory, bypass safety interlocks for testing, assume simulation friction/noise matches reality, or command hardware without validated units/frames.

## Hierarchy and routing

- Broader skills: implementation.
- No narrower bundled child is declared.
- Cross-cutting facets: embedded-device-security.
- Required skills: verification, simulation-device-testing.

## Control the physical boundary

Document the unit, coordinate frame, timestamp, uncertainty, and validity interval of each measurement and command. Transform once at an explicit interface rather than compensating with unexplained sign changes or rotations. Separate a locally continuous estimate from a global estimate that may jump after relocalization; a correction to the map must not silently become an unsafe actuator step.

A tracking controller is not an error gain. On a plant with mass under gravity, a proportional term alone cannot hold a moving reference: compensate the modelled dynamics (gravity, Coriolis, inertia) or feed the reference acceleration forward, then close the loop around the residual error. Clamp every command to the actuator's real envelope and say which limit you clamped to. A derated, saturated, or unresponsive actuator is a state to detect and report, not a disturbance to fight: back the demand off, hold the axis inside its limits, and resume when authority returns. Measure the result the way an acceptance test will, with tracking error in the plant's own units, limit and saturation counts, watchdog latency in control cycles, and recovery time, and run the repository's own check before you claim it works.

Define who owns each transform, estimator update, plan, and actuator command. Bound speed, force, travel, acceleration, timing, and stale command behavior to the actual plant. Use verified interlocks, watchdogs, and an independent stop path where the hazard analysis requires them. A model's confidence is not permission to move hardware.

Test calibration errors, delayed or missing sensors, saturation, timing jitter, localization loss, and recovery. Start with simulation and controlled interfaces, then obtain hardware evidence only within authorized safe conditions. Record the gap between simulated noise or friction and measured behavior; do not transfer stability claims from one trajectory or environment to another without evidence.

Reuse ROS frame conventions when ROS is the target, documenting justified exceptions. Other platforms need equivalent explicit units, frame semantics, ownership, and safety limits, not mandatory ROS packages. The implementation parent and device testing requirement supply execution and evidence discipline; this skill owns sensing and control consequences.

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.


## Worked examples

Worked case: a mobile base drifts after relocalization and the controller commands a step into a wall. Fix: keep the locally continuous estimate for control, apply map corrections as bounded adjustments, clamp velocity to the validated envelope, and verify with a localization-loss recovery test before claiming the fix.

## Anti-patterns and rationalizations

| Excuse | Reality |
| --- | --- |
| It worked in simulation, so it will work on the rig. | Simulation friction and noise do not match reality. Transfer needs hardware evidence at the boundary the claim depends on. |
| Raise the proportional gain until the error is small. | A gain is not dynamics compensation. Model gravity and inertia first, then tune the residual loop. |
| Bypass the interlock briefly to test the motion. | Interlocks stay in circuit. A test needing them open is testing the wrong configuration. |
| The map correction jumped, so command the correction as a step. | Local continuity governs control. Bound the correction so it cannot become an unsafe actuator step. |

## Verification checklist

- [ ] Units, coordinate frame, timestamp, and validity interval documented for every measurement and command
- [ ] Transforms happen once at an explicit interface with a named owner
- [ ] Gravity, inertia, and Coriolis terms are compensated or feedforward is used before closing the loop on residual error
- [ ] Every command is clamped to the validated actuator envelope, and the clamp applied is reported
- [ ] Saturation, dropout, stale command, and watchdog behavior are detected states, not silently fought
- [ ] Progress goes simulation, then hardware in loop, then controlled physical test inside authorized bounds
- [ ] Tracking error, saturation counts, watchdog latency, and recovery time are measured in plant units
