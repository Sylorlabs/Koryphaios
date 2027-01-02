---
name: interaction-design
description: Design behavior and state transitions before visual treatment: task flows, preconditions, feedback, progress, cancel, undo, recovery, and handoffs. Use when a task needs interaction design, task flow, state transitions, undo, or recovery; not for navigation/findability, visual styling, copy, or accessibility conformance alone.
---

# Interaction design

Design the behavior before the visual treatment. Start with the person's goal, current state, available actions, system constraints, and consequences. Model each consequential interaction as an explicit contract: preconditions → action → immediate feedback → processing/partial state → completion or failure → cancellation/undo/recovery. Add a state only when it changes what the person can understand or do.

For each flow, cover the relevant initial, empty, loading/progress, partial, invalid, blocked, success, failure, interrupted, offline/reconnecting, restored, and irreversible states. Preserve predictability: the same action under the same visible conditions should not produce surprising outcomes. Preserve controllability: expose cancellation, reversal, confirmation, or a safe recovery path in proportion to consequence and reversibility. Never invent an undo path for an irreversible operation; make the consequence clear before commitment instead.

For cross role flows, follow the behavior through each handoff until the intended human outcome is reached. Submission, delivery, or an intermediate status is terminal only when it is the actual outcome. Make state, ownership, permissions, failure, and recovery explicit for recipients when they affect completion.

For AI, predictive, or generated interactions, model uncertainty and human control as part of the interaction contract: what the system proposes or generates, what evidence or provenance is visible, what the person can inspect, edit, reject, or confirm, and which action causes side effects. Treat confidence, explanations, citations, and user feedback as interface signals rather than proof that an output is correct.

Treat keyboard, pointer, touch, voice, controller, and assistive input conventions as medium specific evidence rather than universal rules. Keep the behavioral contract independent from control placement or styling so the appropriate interface skill can implement it faithfully.

Verify the transition model rather than only the happy path screen. Walk representative success, error, cancellation, retry, interruption, and recovery paths and check that feedback reflects actual system state. If the implementation cannot distinguish states the design depends on, surface that as an engineering contract gap rather than papering it over in copy.

Respect established product behavior and control conventions unless the task or evidence establishes a reason to change them. Do not redesign adjacent flows, add confirmation steps, or introduce new interaction states merely to make the solution look more comprehensive. Keep every added state tied to a user decision, system fact, or recovery need.

Keep organization/findability with `information-architecture`, visual hierarchy with `visual-interface-design`, language with `content-error-design`, accessibility requirements with `accessibility-practice`, and observed task performance with `usability-evaluation`.

## Worked example

Input: a bulk delete action in a file manager. Interaction contract before any visual treatment:

```text
Precondition: selection is non-empty; confirm the exact items and count the person selected.
Action: Delete (irreversible, no undo path invented).
Immediate feedback: progress with count completed, per-item failure state, and a Cancel that stops remaining items without pretending completed deletions are undone.
Partial state: some items deleted, some failed; the list shows which, and Retry targets only the failures.
Terminal states: success (selection cleared, undo unavailable stated plainly), failure (inline reason plus recovery), interrupted (offline: queued or blocked, stated, not silently dropped).
Handoff: a collaborator who owns some items sees a request, not a deletion; the requester's intermediate "submitted" state is not the outcome.
```

## Verification checklist

- [ ] Goal, current state, available actions, constraints, and consequences modeled before visual treatment
- [ ] Each consequential flow written as precondition, action, feedback, processing or partial state, completion or failure, cancel/undo/recovery
- [ ] Relevant initial, empty, loading, partial, invalid, blocked, success, failure, interrupted, offline, restored, and irreversible states covered only where they change what the person can do
- [ ] Cancellation, reversal, confirmation, or safe recovery proportional to consequence and reversibility; no invented undo for irreversible operations
- [ ] Cross role flows followed through each handoff to the human outcome, not stopped at submission
- [ ] AI or generated output modeled with provenance, inspect/edit/reject/confirm controls, and the side effecting action named
- [ ] Transition model walked on success, error, cancel, retry, interruption, and recovery paths; implementation gaps surfaced as contract gaps
- [ ] For consequential actions with an arming/confirmation step, preconditions at arm time are rechecked at commit and invalidation while armed blocks commit; states blocked by a precondition offer an explicit path out rather than a dead end
- [ ] Unknown outcomes of actions with side effects are reconciled before unsafe retry; consequential actions or actions that cannot be repeated safely require the appropriate fresh deliberate confirmation and rechecked preconditions. Do not insert unnecessary arming into a harmless refresh or a verified idempotent recovery path.

## Antipatterns and rationalizations

| Excuse                                                 | Reality                                                                                                      |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| "Add undo everywhere for safety."                      | Never invent undo for an irreversible operation. Make the consequence clear before commitment instead.       |
| "The request was submitted, so the flow is done."      | Submission is an intermediate state. Follow the handoff to the intended human outcome for each role.         |
| "More states and confirmations look more thorough."    | Add a state only when it changes what the person can understand or do. Decoration is not completeness.       |
| "Confidence scores and explanations prove the output." | They are interface signals, not proof. Show provenance and let the person inspect, edit, reject, or confirm. |
| "The happy path screen demonstrates the design."       | Walk error, cancel, retry, interruption, and recovery; check feedback reflects actual system state.          |

[Sources](references/sources.md).
