---
name: developer-experience
description: Design and evaluate the end-to-end experience of developers using APIs, SDKs, languages, tools, configuration, diagnostics, and technical workflows. Use when the task concerns developer experience, SDK or API usability, tooling UX, developer onboarding, integration friction, or a developer journey across multiple technical surfaces.
---

# Developer experience

Start from the developer's actual job, environment, constraints, and failure cost. Treat installation, authentication, configuration, APIs or commands, documentation, examples, diagnostics, observability, upgrade, rollback, and removal as one journey when they are part of the same task. Route contract-, medium-, wording-, documentation-, or test-specific depth to the narrower specialist rather than duplicating it here.

Reduce unnecessary cognitive load, shorten trustworthy feedback loops, and protect focused work without hiding state the developer needs. Make concepts, lifecycle, ownership, side effects, permissions, limits, version assumptions, and uncertain outcomes explicit. Prefer predictable conventions, inspectability, reversible defaults, and deliberate escape hatches over magic or brevity.

Validate first success, repeat use, failure diagnosis and recovery, answer-finding, compatibility and migration, rollback, and removal in a faithful environment. Evaluate first use and repeat or failure use with multiple signals: developer-reported friction or confidence, task completion or recovery behavior, and relevant system evidence. Combine developer feedback with task and system evidence; do not use one activity metric, fewer lines of code, or a fast demo as proof of good developer experience.

Make the measurement plan concrete. Include a first-use row and a repeat-use or failure-recovery row, and for each row name a developer signal, a task or recovery outcome, a system signal, and the decision the combined evidence can change. A general statement that several signals matter is not a measurement plan.

In the deliverable, clearly distinguish first use from repeat use or failure recovery, and name the developer feedback, task outcome, and system signal for each. Use the caller’s prescribed labels and schema when one exists. Include at least one concrete measure and one decision for each row. For a plan-only task distinguish proposed measures from actual observations; do not invent user research or system measurements.

[Sources](references/sources.md).

## Workflow

1. Name the developer job, environment, constraints, and the cost of failure.
2. Walk the journey end to end: install, authentication, configuration, first success, repeat use, failure diagnosis, upgrade or rollback, and removal.
3. For each stage, find the point where state is hidden, feedback is slow, or the escape hatch is missing.
4. Choose a measurement row for first use and one for repeat use or failure recovery.
5. Prioritize the highest evidenced friction stage and plan how to measure again with the same signals. Implement and measure again only when requested and feasible; label unexecuted validation and specify the evidence needed next.

## Worked example

| Row                            | Developer feedback                        | Task outcome                     | System signal                        | Decision it can change                                       |
| ------------------------------ | ----------------------------------------- | -------------------------------- | ------------------------------------ | ------------------------------------------------------------ |
| First use                      | "I could not tell whether auth succeeded" | Time to first successful call    | Auth error rate in the first session | Surface auth state in the setup output                       |
| Repeat use or failure recovery | "The error told me the code, not the fix" | Recovery without support contact | Repeat-with-same-error rate          | Rewrite the top diagnostic message and add the recovery step |

Each row names a concrete measure and the decision the combined evidence can change. Generic statements that feedback matters are not a measurement plan.

## Common mistakes

| Shortcut                             | Why it fails                                     | Correct move                                                 |
| ------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------ |
| Judge by lines of code or demo speed | The first success path hides repeat-use friction | Measure first use and failure recovery separately            |
| Hide state to look simple            | Developers cannot diagnose what they cannot see  | Make lifecycle, limits, and uncertain outcomes inspectable   |
| Optimize brevity over predictability | Magic breaks differently on every surface        | Prefer conventions and reversible defaults                   |
| Survey without a task                | Opinions do not locate the friction stage        | Pair reported friction with observed task and system signals |

## Verification checklist

- [ ] The journey stages in scope are enumerated, including removal and rollback where applicable
- [ ] First use and repeat use or failure recovery rows are labeled explicitly
- [ ] Each row names developer feedback, task outcome, and system signal
- [ ] Each row states a concrete measure and the decision it can change
- [ ] For claims of implemented improvement, validation ran in a faithful environment or unavailable stages are named. For a plan-only deliverable, the measurement contract identifies target tasks, environment, evidence and planned/blocked versus observed status.
