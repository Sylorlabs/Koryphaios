---
name: project-program-management
description: Manage projects and programs through outcomes, dependencies, ownership, critical path, risk, decisions, evidence, and adaptive delivery. Use when the request specifically requires project management, program management, critical path plan, delivery program.
---

# Project Program Management

## Responsibility

Translate objectives into measurable deliverables and work packages with owners, dependencies, decision gates, acceptance evidence, and realistic capacity. Identify critical path and uncertainty separately from task volume, maintain risk/decision logs, and replan when evidence changes.

Verification focus: Review milestone evidence, dependency readiness, risk trends, blocked ownership, forecast accuracy, and acceptance criteria at each decision point; close work only when downstream consumers can use the result.

Failure boundaries: Do not use percent-complete theater, treat every task as equal priority, hide unresolved dependencies inside dates, or optimize schedule by removing verification/recovery work invisibly.

## Hierarchy and routing

- Broader skills: planning.
- No narrower bundled child is declared.

## Control dependencies and decisions

Define usable deliverables and their acceptance owners before organizing work. Connect activities by actual prerequisites, lead times, scarce capacity, and external decisions. Show assumptions separately from committed dates. A task count or percentage complete does not reveal whether the critical dependency can finish.

Maintain a coherent baseline and a current forecast. When evidence changes, identify which dependencies, resources, costs, or downstream commitments change with it. Record the decision and its reason instead of silently moving a deadline. Distinguish remaining effort from elapsed duration and availability.

Track risks by trigger, consequence, owner, response, and review point. Include integration, acceptance, recovery, and operational handoff in the plan. Escalate a dependency without a responsible owner rather than hiding it in a generic risk list. Do not recover a schedule by removing verification work without an explicit tradeoff decision.

At review, inspect completed deliverables, blocked prerequisites, forecast error, and whether the recipient can actually use the result. Use the smallest cadence and artifact set that preserves those decisions. Investment appraisal is separate from delivery management, and no particular scheduling product or ceremonial framework is mandatory.

## Worked example

Goal: ship a customer billing migration by a fixed date.

- Deliverable and acceptance owner: "Migrated billing export, accepted by Support Lead when the reconciliation report matches the source totals."
- Work packages: schema cutover (depends on data backfill verification), export job (depends on cutover), support runbook (parallel, owner named).
- Critical path: backfill correctness -> cutover -> export acceptance. Elapsed lead time and a scarce data-engineering slot sit on this path; a long list of independent UI tasks does not.
- Risk entry: trigger "backfill row mismatch above 0.1 percent", consequence "cutover delayed", owner "Data lead", response "replay the delta window", review point "daily until cutover".
When the backfill slips two days, record the decision, move the forecast, and state which downstream commitment changed. Do not silently absorb the slip by deleting the reconciliation check.

## Anti-patterns

| Excuse | Reality |
|---|---|
| "80 percent complete, so we are on track" | Percent complete hides whether the critical dependency can finish. Report remaining effort on the critical path instead. |
| "Add the missing dependency to the risk list" | A dependency without an owner is a blocked deliverable. Assign an owner or escalate it. |
| "Recover the date by cutting verification" | Removing verification is a tradeoff decision. Record it explicitly with its risk, never hide it in the schedule. |
| "Every task is priority one" | Equal priority is no priority. Sequence by dependency and critical path. |
| "The date moved, no note needed" | Record the decision and reason so downstream commitments can replan from evidence. |

## Verification checklist

- [ ] Each deliverable has an acceptance owner who can actually use the result
- [ ] Dependencies name prerequisites, lead times, and scarce capacity, not just dates
- [ ] Critical path is identified separately from total task volume
- [ ] Assumptions are shown separately from committed dates
- [ ] Baseline and current forecast both exist, with recorded reasons for changes
- [ ] Every risk has a trigger, consequence, owner, response, and review point
- [ ] Integration, acceptance, recovery, and handoff work is inside the plan
- [ ] Review checked blocked prerequisites and forecast error, not only percent complete

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
