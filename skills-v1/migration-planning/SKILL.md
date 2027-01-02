---
name: migration-planning
description: Plan compatible transitions between schemas, APIs, runtimes, data stores, or architectures. Use when old and new states must coexist or data movement, cutover, and rollback affect safety; use release-planning for ordinary compatible rollouts and provider skills for platform-specific mechanics.
---

# Migration Planning

A migration changes which state or contract is authoritative. Establish whether old and new versions must coexist or whether an authorized offline/atomic cutover is viable. Explain who produces and consumes each contract, how any mixed versions behave, how progress is measured, and how the system returns to a safe state if a phase fails.

## Migration workflow

1. **Inventory the transition surface.** Identify producers, consumers, persistent state, schemas/protocols, runtime versions, background jobs, external clients, operational ownership, and every irreversible dependency. Record the current and target versions rather than assuming a generic "old" and "new."
2. **State invariants and compatibility first.** Define what must remain true during coexistence: read/write compatibility, ordering/idempotency, uniqueness, availability, latency, data-loss limits, client support, and security/authorization semantics. Classify changes as backward-compatible, forward-compatible, or breaking for each active producer/consumer pair.
3. **Choose the transition shape from compatibility needs.** When versions must coexist, prefer expand/contract: add compatible structures, deploy tolerant readers/writers, backfill, move authority, then retire unused paths. An offline or atomic replacement can be valid when downtime, data size, consumers, and recovery permit it; document those preconditions. A major version label does not itself provide a migration strategy.
4. **Make data movement resumable.** Define source-of-truth ownership, checkpoints, idempotency/deduplication, retry behavior, rate limits, reconciliation, and validation. Distinguish copying data from proving completeness and correctness. For dual-write periods, define divergence detection and which side wins conflicts.
5. **Design cutover as a gate, not a date.** Specify measurable preconditions, traffic/client cohorts, observation windows, capacity headroom, telemetry, and stop conditions. Progressive or canary cutovers should advance only on observed health and compatibility evidence.
6. **Separate rollback from roll-forward.** Before each phase, state whether it is reversible, what state must be preserved for rollback, and when rollback becomes unsafe because new writes or destructive transforms have crossed a point of no return. If rollback is no longer credible, define a tested roll-forward/recovery path instead of claiming one.
7. **Communicate deprecation and removal explicitly.** For public APIs or shared contracts, publish the compatibility/deprecation window, client migration path, and removal signal. A sunset date is a coordination aid; retirement still requires evidence that required consumers have moved.
8. **Verify cleanup last.** Remove compatibility shims, old columns/topics/endpoints, duplicated infrastructure, or old runtime support only after telemetry and reconciliation prove they are no longer needed. Cleanup is a separate migration phase with its own rollback/recovery implications.

## Evidence

Preserve a producer/consumer compatibility matrix, phase/state diagram, planned or observed migration checkpoints, reconciliation and cutover criteria/results, rollback or roll-forward evidence, and the evidence required to prove obsolete paths unused before deletion. For a plan-only task, define each check, threshold, and expected observation; distinguish an executed disposable simulation from production evidence and mark unrun checks planned or unavailable. A simulated drill can validate the modeled transition, not a production cutover or cleanup.

## Boundaries

- `release-planning` owns staged delivery of an already-compatible release; this skill owns coexistence, state/contract transition, cutover, and migration cleanup.
- `api-contract-design` owns the target API/schema contract; this skill owns how existing consumers move safely between old and new contracts.
- Database/provider/language skills own engine-specific commands and semantics; this skill owns cross-version sequencing, compatibility, backfill, cutover, and recovery.
- `terraform-iac` owns Terraform state/import/moved/provider mechanics. A Terraform state move with unchanged system behavior is not a general system migration.
- `verification` and `reliability-verification` can independently judge the completed migration or drill. This skill owns transition design; execute the plan or mutate state only when the task authorizes implementation.

## Worked example

Input: move billing records from a legacy table to a new schema while old and new services both run.

```text
Good: compatibility matrix per producer/consumer pair; expand phase adds the new columns and tolerant readers; backfill runs resumably with checkpoints and idempotent writes; authority moves behind a measured cutover gate (reconciliation mismatch rate, error budget, observation window); rollback stays credible until the named point of no return, after which a tested roll-forward path replaces it; old column retired only after telemetry proves zero reads.
Bad: a big-bang rewrite scheduled by date, dual writes with no divergence detection, and a rollback claim after destructive transforms have already run.
```

## Verification checklist

- [ ] Transition surface inventoried: producers, consumers, state, versions, jobs, external clients, irreversible dependencies
- [ ] Invariants stated per phase: compatibility class, ordering, idempotency, uniqueness, data-loss limits, authorization
- [ ] Transition shape chosen from coexistence needs (expand/contract versus justified atomic cutover with preconditions)
- [ ] Data movement resumable: source of truth, checkpoints, dedupe, reconciliation, and completeness proof defined
- [ ] Dual-write divergence detection and conflict winner defined where dual writes exist
- [ ] Cutover gated on measurable preconditions and observation windows, not a calendar date
- [ ] Rollback credibility assessed per phase; point of no return named; tested roll-forward defined beyond it
- [ ] Deprecation window and consumer migration path published; cleanup and proof of non-use scheduled last
- [ ] Simulations and unavailable production evidence labelled explicitly
- [ ] The delivered plan artifact substantively covers the producer/consumer matrix, phase gates, rollback or roll-forward boundary, and cleanup with telemetry instead of a thin paragraph
- [ ] The test plan covers edge cases; for an explicitly authorized/supplied executable drill, report concrete executed checks and counts with their observed outcomes. Report a planned or unavailable check as such, never as an executed test or production result.

## Antipatterns and rationalizations

| Excuse                                   | Reality                                                                                           |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------- |
| "Copy finished, so migration is proven." | Copying is not completeness. Reconcile counts, checksums, and invariants before moving authority. |
| "We can always roll back."               | Destructive transforms and new writes cross a point of no return. Name it and test roll-forward.  |
| "The date arrived, so cut over."         | Gates advance on observed health and compatibility evidence, with stop conditions.                |
| "Dual write is simple."                  | Without divergence detection and a conflict rule, the copies drift silently.                      |
| "Old path can be deleted this release."  | Retirement needs telemetry proof of non-use, and cleanup is its own phase.                        |

Use [the maintained source map](references/sources.md) for compatibility, deprecation, progressive rollout, and rollback guidance.
