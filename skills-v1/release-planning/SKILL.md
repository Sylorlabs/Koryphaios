---
name: release-planning
description: Plan production exposure, readiness gates, canaries, rollback, and release ownership. Use when rollout policy or a release decision is central; use cicd-engineering for pipeline mechanics and migration-planning for coexistence of old and new contracts or state.
---

# Release Planning

A release is a controlled exposure of a known change to real users or workloads. The plan must bind the release decision to one exact artifact/configuration set, define what evidence permits each increase in exposure, and make stopping or reverting safer than continuing blindly.

## Release workflow

Before expanding the plan, inspect the task's evidence boundary and deliverable contract. When a repository or simulation supplies an evidence packet, telemetry fixture, rollout simulator, or required output files, treat provided records as observed evidence within that exercise and keep genuinely absent facts unresolved. Complete the requested decision, verification, and traceability artifacts first; do not replace an executable bounded task with a generic production checklist or wait for real-world approvals that the task intentionally does not provide.

1. **Identify the release unit.** Record exact versions of the application, configuration, model, and feature flags, artifact digests or immutable identifiers, dependencies, affected surfaces, owners, intended environments, user cohorts, support commitments, and any compatibility assumptions. Do not treat a branch name or "latest" as the release unit.
2. **Set readiness gates before exposure.** Require the relevant build/test/security/reliability checks, capacity/quota readiness, observability coverage, runbooks/support ownership, rollback/disable path, and review of known issues. Gate on evidence that exists, not checklist language alone.
3. **Choose progressive exposure deliberately.** Use canary or staged cohorts sized to limit blast radius while still producing representative signals. Separate canary and control populations when comparison matters, and define whether cohorts are by instances, traffic, tenants, regions, devices, or feature flags.
4. **Define measurement and observation windows.** Name the service/user metrics, error budget/SLO signals, business guardrails, sample sufficiency, warm-up effects and minimum observation time. A short green interval with insufficient traffic is not a successful stage.
5. **Write deterministic stop/go rules.** For each stage, specify thresholds that advance, hold, disable, or roll back. Include ambiguous telemetry, missing data, unrelated incidents, and operational blackout periods. Humans may override, but the override and rationale become release evidence.
6. **Make recovery executable.** Define the previous known-good release, rollback/feature-disable mechanism, dependency compatibility, expected rollback time, data/configuration constraints, and verification after recovery. If rollback is unsafe because of a state/contract transition, compose `migration-planning` and define roll-forward instead of claiming a simple revert.
7. **Coordinate operations and support.** Name release commander/owner, monitoring and support contacts, user/customer communication triggers, maintenance/change windows where applicable, and escalation path into `incident-response` if impact becomes an incident.
8. **Close the release with evidence.** Confirm full rollout state, user/service health, support signals, outstanding exceptions, artifact/config identity, and removal of temporary canary/flag controls only when safe. Record what was learned and preserve failed-stage evidence as regression input. In bounded repository work, map every material claim to the supplied evidence identifiers or explicitly mark it inferred, assumed, unresolved, or unavailable; cover every requested verification check and required artifact before adding optional narrative. Re-open the completed artifacts and verify their structure rather than treating a plan to verify as verification.

## Boundaries

- `cicd-engineering` owns workflow permissions, build/test jobs, artifact transport, protected environments and deployment concurrency; this skill owns production exposure policy and go/no-go decisions.
- `migration-planning` owns mixed-version compatibility, state/data backfill, cutover and irreversible transition sequencing; this skill owns rollout of a change that is already compatible with the current production state.
- `reliability-verification` owns an independent verdict on an already-defined release or recovery test; this skill owns designing the release gates and progression.
- `incident-response` owns active incident command/mitigation once the release causes operational impact; the release plan supplies stop/rollback and handoff context.
- `product-management` owns roadmap/customer prioritization; this skill owns safe operational delivery of the chosen release.

## Worked example

Rolling out a checkout change to production:

- Release unit: application digest, configuration revision, and flag state recorded exactly. "Latest from the branch" is not a release unit.
- Stages: internal cohort, then 1 percent of tenants, then 25 percent, then full. Cohorts are defined by tenant, and canary and control populations stay separate so comparison is possible.
- Go rule per stage: error budget consumption under the named threshold for at least the minimum observation window with sufficient traffic, plus business guardrail (checkout completion) not regressing beyond its bound.
- Stop rule: ambiguous telemetry (missing metrics while traffic flows) holds the stage; a breached error budget rolls back to the previous known-good release unit, with rollback time and post-recovery verification named in advance.
- If rollback is unsafe because the change altered persisted state, the plan composes `migration-planning` and defines roll-forward instead of claiming a simple revert.

## Anti-patterns

| Excuse | Reality |
|---|---|
| "Green for ten minutes, promote to full" | A short green interval with insufficient traffic is not a successful stage. Name sample sufficiency and minimum observation time. |
| "Release unit: current master" | A branch name is not an immutable artifact. Record digests, configuration, flags, and dependencies. |
| "Rollback is one click" | Prove the previous known-good unit, the mechanism, compatibility, expected time, and post-recovery verification. If unsafe, plan roll-forward. |
| "Checklist language passed, gates are ready" | Gate on evidence that exists, not on the presence of a checklist. |
| "Missing metrics mean no problems" | Ambiguous or missing telemetry is a hold condition with a written rule, not a pass. |
| "Overrides need no record" | A human override with rationale becomes release evidence. Unrecorded overrides corrupt the release record. |

## Verification checklist

- [ ] Release unit pinned by immutable artifact, configuration, model, and flag identity
- [ ] Readiness gates tied to existing evidence (build, test, security, capacity, observability, runbook, rollback path)
- [ ] Progressive exposure sized to limit blast radius, cohorts defined, canary and control separable
- [ ] Measurement windows named with thresholds, sample sufficiency, and warm-up handling
- [ ] Deterministic stop, hold, and rollback rules written per stage, including missing-data behavior
- [ ] Recovery executable: previous known-good unit, mechanism, compatibility, expected time, post-recovery check
- [ ] Owner, commander, support contacts, and incident escalation path named
- [ ] Close-out evidence recorded, including failed stages preserved as regression input
- [ ] Bounded-task evidence mapped to supplied identifiers or marked inferred, assumed, unresolved, or unavailable

Use [the maintained source map](references/sources.md) for canary, release-engineering and compatibility guidance.
