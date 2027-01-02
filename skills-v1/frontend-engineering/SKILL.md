---
name: frontend-engineering
description: Engineer presentation and interaction boundaries across the confirmed target medium without treating frontend as a synonym for browser code. Use when implementing or refactoring a frontend, user interface, presentation layer, device-facing interface, or when the medium must be established before selecting a platform or framework specialist.
---

# Frontend engineering

Own the presentation and interaction boundary: what the consumer sees and does, in which medium, with what state, feedback, failure, and recovery behavior. Platform and framework depth belong to narrower child skills once the medium is confirmed; this skill establishes the medium and the contract they implement.

## Scope and routing

Establish the consumer, primary job, target medium, input and output modes, runtime, toolkit, platform conventions, accessibility surface, and verification environment before choosing implementation patterns. Inspect the existing product and its meaningful states in the real runtime when available.

Route confirmed medium and framework depth to the relevant child skill. Do not import DOM, CSS, React, browser, REST, or database assumptions without repository, runtime, or user evidence.

## Workflow

1. **Establish the medium and consumer.** Name the target medium, primary job, input and output modes, runtime, toolkit, and verification environment from evidence, not from the word "frontend".
2. **Translate goals into flows and state ownership.** Define explicit flows, information hierarchy, state ownership, actions, feedback, failure, and recovery. Keep domain state distinct from presentation state.
3. **Reuse proven conventions.** Follow existing product and platform conventions unless evidence justifies divergence.
4. **Treat interruption as a primary transition.** Define what happens when a task is cancelled, superseded, backgrounded, or resumed, including whether stale work remains actionable, which presentation state is shown, and the deterministic `focusTarget` or selection destination when the previously focused control disappears. Do not mark interruption recovery complete merely because the task can be rediscovered; the return path must restore a usable context in the real medium.
5. **Design and verify observable behavior in the real target.** Specify checks for primary tasks, keyboard or equivalent non-pointer operation, focus or selection, loading, empty, partial, error, disabled, success and destructive states, interruption, overflow, resize or display changes, localization pressure, and reduced-motion or equivalent accessibility behavior where applicable. For an implemented change, exercise these in the real target before claiming verified behavior. For a plan-only request, provide the test steps, expected observations, target runtime, and unexecuted status; do not substitute screenshots or unit tests for interaction evidence.

## State contract

For every consequential state, record the domain owner, presentation owner, permitted actions, rule for stale data, recovery path, and evidence oracle. A state that represents work in progress permits the interruption the product supports; when the domain forbids cancellation, state that prohibition explicitly instead of leaving the action silently absent. In a verification contract, distinguish `planned` or `blocked` from an observed runtime result and preserve the exact missing environment or capture requirement.

When a plan carries an explicit status/platform field, follow the supplied schema and identify the reviewed surface exactly. Absent a caller-enforced vocabulary, use an explicit plan state such as `planned`, `ready-for-implementation`, or `verified`; the last requires target-runtime evidence. A plan contract identifies exact checks and their execution status without claiming native or browser results that were not observed.

## Worked example

Input: add a resumable import wizard to an existing product whose medium and framework are not yet confirmed.

Output: establish the consumer, primary job, medium, input modes, runtime, and verification environment before selecting any framework specialist. Separate domain state (import progress owned by the server) from presentation state (wizard step, focus destination). Define cancellation, backgrounding, and resume as first-class transitions with a deterministic `focusTarget` when the previously focused control disappears, and verify the resumed context in the real target, not from a screenshot or unit test. Record each consequential state with its owners, permitted actions, stale-data rule, recovery path, and evidence oracle before routing depth to a child skill.

## Common mistakes

| Temptation                                                            | Reality                                                                                                     |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Treat "frontend" as a synonym for browser, DOM, or React code         | The medium must be established from evidence; desktop, device, and embedded surfaces follow different rules |
| Import framework or platform assumptions before confirming the medium | Unconfirmed assumptions silently choose the wrong specialist and runtime                                    |
| Mix domain state into presentation state                              | Ownership confusion makes recovery and stale-data rules unstateable                                         |
| Treat interruption as an afterthought, or rediscovery as recovery     | Cancellation, backgrounding, and resume need explicit transitions and a restored usable context             |
| Substitute screenshots or unit tests for interaction evidence         | Verify observable behavior in the real target, including keyboard operation and every meaningful state      |

## Completion checklist

- [ ] Consumer, primary job, target medium, input/output modes, runtime, and verification environment are established from evidence.
- [ ] Flows, information hierarchy, and state ownership separate domain state from presentation state.
- [ ] Interruption transitions (cancel, supersede, background, resume) define stale-work actionability and the deterministic focus destination.
- [ ] Every consequential state records domain owner, presentation owner, permitted actions, stale-data rule, recovery path, and evidence oracle.
- [ ] Observable behavior was verified in the real target across meaningful states for an implementation claim; a plan-only deliverable specifies these checks and labels unexecuted or blocked evidence, including non-pointer operation and accessibility behavior where applicable.
- [ ] Child-skill routing is recorded, and no browser, DOM, framework, REST, or database assumption was imported without evidence.

Use [the maintained source map](references/sources.md) for facts that depend on versions and for source conflicts.
