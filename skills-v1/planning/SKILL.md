---
name: planning
description: Create bounded, acceptance-driven implementation plans. Use when the request specifically requires planning, plan and implement a feature; prefer a narrower child only when its boundary is established.
---

# Planning

## Responsibility

Translate the task contract into coherent dependency-ordered work with explicit acceptance criteria, risks, and verification.

## Hierarchy and routing

- This is a graph root for its responsibility.
- Narrower children: architecture-planning, business-case-analysis, migration-planning, product-management, project-program-management, release-planning, startup-operations.

## Turn outcomes into decisions

Establish the desired outcome, affected people, current state, constraints, authority, and observable acceptance criteria. Separate confirmed facts from preferences, assumptions, risks, and open choices. Inspect the relevant workspace or source evidence before naming an implementation surface. Do not promote a tentative stack or architecture into a requirement.

Choose a narrower planning child when its boundary is established. Keep the next work concrete and dependency ordered: target surface, owner, input, intended result, and the check that determines whether to advance. Plan distant work at a coarser level when discovery can change it. An activity list or date alone is not a falsifiable milestone.

Expose the highest-consequence uncertainty and a bounded way to resolve it. Prefer a representative, authorized probe before an expensive commitment. Record consequential alternatives, why one is preferred, and what evidence would reopen that choice. Identify compatibility, affected consumers, and rollback or forward recovery before an irreversible step.

Reconcile the plan when evidence, dependencies, or authority change. Mark estimates that depend on unresolved discovery instead of disguising them as commitments. A request for a plan does not authorize executing it; proposed acceptance tests are not completed verification. Explicit host Plan mode has its own `plan-mode` contract and must not be inferred from every use of the word planning.

## Completion evidence

- Current-state evidence, decision rationale, and unresolved assumptions
- A dependency-ordered plan whose phases carry an identifier, owners or owner assignments still needed, prerequisites, an observable decision gate and a rollback or forward recovery. Use the exact machine-readable dependency graph when the task declares one; otherwise use a format appropriate to the decision and audience.
- Dependency-ordered work with observable acceptance and recovery boundaries
- Proposed verification separated from checks actually performed during discovery. A plan can specify a complete gate without executing it; record its actual execution status as not run, blocked, or observed. No planned gate authorizes advancing or establishes a live implementation pass.

## Worked example

A request to "plan the billing migration" resolves into a bounded plan: current-state evidence (existing contracts, grandfathered cohorts, open rollback questions), then dependency-ordered phases each carrying an identifier, owner, prerequisites, a gate, and a rollback. The highest-consequence uncertainty (whether the provider supports the needed refund semantics) gets a small authorized probe before any commitment, and the migration phase stays coarse until that probe returns. Acceptance criteria are observable checks per phase, and proposed verification is labeled as proposed, never as already performed.

## Verification checklist

- [ ] Outcome, affected people, current state, constraints, and authority are established before steps are named
- [ ] Confirmed facts are separated from preferences, assumptions, risks, and open choices
- [ ] Each phase carries an identifier, owner, prerequisites, a gate, and a rollback, with dependencies expressed as prerequisites
- [ ] The highest-consequence uncertainty has a bounded resolution path, ideally a small authorized probe
- [ ] Compatibility, affected consumers, and rollback or forward recovery are identified before any irreversible step
- [ ] Proposed verification is separated from checks actually performed during discovery

## Common mistakes and rationalizations

| Temptation                                          | Reality                                                                                                                |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| "List the activities with dates; that is the plan"  | An activity list or date alone is not a falsifiable milestone; each phase needs a gate and a check                     |
| "Name the stack now so the plan feels concrete"     | Do not promote a tentative stack or architecture into a requirement before evidence supports it                        |
| "Plan distant work in the same detail as next week" | Discovery can change distant work; plan it coarsely until the relevant uncertainty resolves                            |
| "A written plan authorizes executing it"            | A request for a plan does not authorize execution; keep proposed acceptance tests distinct from performed verification |
| "Estimates are commitments once written down"       | Mark estimates that depend on unresolved discovery instead of disguising them as commitments                           |
| "Mention Plan mode because the user said planning"  | Explicit host Plan mode has its own contract and must not be inferred from the word planning                           |

Use [the maintained source map](references/sources.md) for facts that depend on versions and for source conflicts.
