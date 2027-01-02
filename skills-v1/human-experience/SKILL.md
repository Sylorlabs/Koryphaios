---
name: human-experience
description: Coordinate cross-cutting human-centred experience decisions without collapsing them into one UX specialty. Use when the task concerns an end-to-end interactive experience or needs multiple UX disciplines.
---

# Human experience

Own the end-to-end human outcome across the whole journey, not a single screen or specialty. Start by naming the people or operators involved, their real goal, context of use, constraints, evidence already available, material unknowns, and what successful completion or recovery means. Separate observed facts, sourced facts, assumptions, and hypotheses; never manufacture user evidence to fill a gap.

Map the journey far enough to expose handoffs, channel changes, waiting, interruption, permission boundaries, failure, recovery, and return. Treat seams between people, systems, online/offline steps, and support/operations as part of the experience when they affect the outcome. Do not optimize one local interaction by making the broader journey harder or less trustworthy.

Use the smallest specialist set that owns the real uncertainty. Route unmet needs and contextual behavior to `user-research`; state/action/recovery contracts to `interaction-design`; concepts, labels, hierarchy, and findability to `information-architecture`; visual hierarchy and direction to `visual-interface-design`; labels/status/errors to `content-error-design`; equitable access requirements to `accessibility-practice`; observed task performance to `usability-evaluation`; and developer-user journeys to `developer-experience`. Coordinate their outputs instead of restating their methods here.

For consequential recommendations, identify the evidence that would falsify the current interpretation and the next cheapest way to obtain it. When evidence is unavailable, return the assumption and decision risk explicitly rather than presenting a polished design opinion as validated fact.

## Deliverable discipline

Produce complete requested deliverables early: the journey map, evidence matrix and decision record should expose gaps from the first usable draft. In a bounded fixture with a fixed budget, avoid repeated changes that do not advance the decision. In ordinary work, revise the artifacts when contradictory observations, a changed constraint or a newly discovered handoff alters the conclusion; preserve the decision and evidence history.

Label every material claim as observed, sourced, assumption, or hypothesis, and label every required element as produced, external, or unavailable with the reason. When the environment supplies only authored records, treat those records as the whole evidence base: trace each one from a claim, and mark anything that needs an unavailable channel, participant, or runtime as unavailable rather than omitting it. An incomplete deliverable hides its own gaps, which is worse than a complete one that states them.

[Sources](references/sources.md).
## Workflow

1. **Name the outcome boundary.** People or operators, their real goal, context of use, constraints, evidence already available, material unknowns, and what successful completion and recovery mean.
2. **Label the evidence.** Observed, sourced, assumption, or hypothesis for every material claim, before any design recommendation is made.
3. **Map the journey far enough.** Handoffs, channel changes, waiting, interruption, permission boundaries, failure, recovery, and return, including seams between people, systems, online and offline, and support or operations.
4. **Select the smallest specialist set.** Route each real uncertainty to its owning discipline (research, interaction, information architecture, visual, content, accessibility, usability, developer experience) and coordinate outputs instead of restating methods.
5. **State the falsifier.** For consequential recommendations, name the evidence that would change the interpretation and the cheapest way to get it.

## Worked example

Situation: account recovery spans sign-in, identity checks, a support handoff, and return to the product, and each team optimizes its own step.

- Boundary: the outcome is a stranded user regaining access without weakening account security; evidence available is funnel metrics and support tickets (observed), while motives are hypotheses until researched.
- Journey map exposes the seam: identity-check failure drops context when handing to support, and the user restarts from zero. That seam, not any single screen, is the experience defect.
- Specialist set: `user-research` for unmet-need evidence at the drop-off, `interaction-design` for the recovery state contract, `content-error-design` for failure wording at the handoff, `accessibility-practice` for the identity-check alternatives. The deliverable labels the support-record channel as available and participant sessions as unavailable, with the decision risk stated.

## Common rationalizations

| Excuse | Reality and correction |
|---|---|
| "This screen tested well, so the experience is good" | A local interaction can be optimized by making the broader journey worse. Evaluate handoffs, interruption, failure, and return as part of the outcome. |
| "Users probably want this" | Unlabeled preference is a hypothesis wearing a fact's clothes. Label observed, sourced, assumption, and hypothesis, and never manufacture user evidence. |
| "We will note the gaps in a follow-up" | An incomplete deliverable that hides its gaps is worse than a complete one that states them. Mark each required element produced, external, or unavailable with the reason. |
| "Every discipline should weigh in" | Coordinate the smallest specialist set that owns the real uncertainty. Restating every method dilutes the decisions that matter. |
| "The design opinion is polished enough" | Polish is not validation. For consequential recommendations, name the falsifying evidence and the cheapest way to obtain it, or carry the risk explicitly. |

## Verification checklist

- [ ] People, goal, context, constraints, evidence base, and unknowns are named before recommendations.
- [ ] The journey covers handoffs, channel changes, waiting, interruption, permissions, failure, recovery, and return.
- [ ] Every material claim is labeled observed, sourced, assumption, or hypothesis, with no manufactured user evidence.
- [ ] The specialist set is minimal and each selection names the uncertainty it owns.
- [ ] Each consequential recommendation states its falsifier and the cheapest evidence that would test it, or carries explicit decision risk.
- [ ] Every required element is labeled produced, external, or unavailable with the reason, and seams were not optimized away locally.
