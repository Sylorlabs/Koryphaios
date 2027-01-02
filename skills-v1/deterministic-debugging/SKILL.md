---
name: deterministic-debugging
description: Debug a repeatable logic, parsing, state, lifecycle, or contract failure by minimizing the reproducer and locating the first causal divergence. Use when the same input or controlled state reliably produces the same wrong behavior.
---

# Deterministic Debugging

Start from a deterministic reproduction: exact input, state, version, command, and expected versus observed behavior. Reduce it while preserving the failure, then trace the relevant transformations or state transitions until the first value, branch, or invariant diverges from the intended contract.

Preserve reviewable evidence from before the fix. Record the output or state for the supplied failing case, the smallest case that still fails, and a working control. When execution is unavailable, derive the outcome from the provided source or trace and label it as unexecuted rather than claiming an observation. Show concrete intermediate values in order, from input and normalization or lookup through the decisive branch or assignment to the wrong result. Identify the first transition that violates the contract; a correct patch alone does not establish that diagnosis.

Use an explicit evidence trace before the correction: input or starting state → relevant transformation, lookup, or state transition → decisive branch or assignment → observed result. For parsing or serialization defects, include raw and normalized tokens, separator/key/value state, and the exact skip, coerce, or assignment decision where relevant. For deterministic lifecycle or cache defects, trace the actual owner, identity, lookup and state changes instead. Preserve the observed starting output when the fixture can run; if it cannot, mark that field unavailable. Reduce the reproducer far enough to show that the defect survives; keep a working control on the same affected path. When empty versus absent fields is the contract, exercise that same field in its absent form. A regression proving only the final fixed output is not sufficient causal evidence; explicitly label missing before-fix observations.

Test the causal hypothesis with a focused observation or assertion before editing. Exercise the highest value negative path at the same boundary where one exists: malformed input, an invalid state, a missing key, or a rejected lookup should follow its documented behavior. Where local recovery is supported, verify a subsequent valid input or state recovers without a restart or global reset; otherwise verify the actual recovery contract and name its required lifecycle boundary. Do not call an unrelated successful path recovery evidence. When a fix is authorized, correct the owning boundary rather than masking the final symptom, then keep the minimized case as regression evidence and rerun the surrounding contract checks. For diagnosis only work, hand off that reproducer and proposed correction without changing the implementation.

Report the before the fix result, minimized reproduction, causal state trace, focused change, after the fix result, and checks actually performed. When edits are delivered as a machine readable patch, preserve its format and put this concise evidence in the separately permitted explanation. Distinguish host checks that will run later from tests already observed; never invent execution evidence.

Use the parent `debugging` discipline for the full reproduce/hypothesize/fix/regress loop. A fixed schedule is still `concurrency-debugging` when correctness depends on overlapping actors, and a locally replayable payload is still `distributed-debugging` when the requested cause crosses service boundaries. Route timing dependent schedules to `concurrency-debugging`, causality across processes or services to `distributed-debugging`, and measured resource/latency regressions to `performance-debugging`. Do not select this specialist merely because a quoted issue, historical note, or example contains debugging trigger words.

## Workflow

1. Fix the exact starting point: input, state, version, command, and expected versus observed behavior.
2. Reduce the reproducer while it still fails, and keep a working control on the same path.
3. Trace values in order from input through normalization and branching to the wrong result.
4. Name the first transition that violates the contract, and test that hypothesis before editing.
5. Fix the owning boundary, keep the minimized case as the regression, and rerun surrounding checks.

## Worked example

Raw token `A=1` is skipped after normalization because the lookup key lost its separator. The evidence trace reads: raw line, normalized line, separator state, lookup decision, committed result. The first divergence is the normalization step, not the final assignment, so the fix belongs there and the regression asserts both the failing token and an absent-key control.

## Common mistakes

| Shortcut                                   | Why it fails                                        | Correct move                                 |
| ------------------------------------------ | --------------------------------------------------- | -------------------------------------------- |
| Patch the final symptom                    | The causal transition stays broken for other inputs | Correct the first divergent transition       |
| Claim an observation that never ran        | Evidence boundaries collapse                        | Label unexecuted derivations as unexecuted   |
| Use an unrelated success as recovery proof | Recovery at another boundary proves nothing here    | Exercise recovery at the same boundary       |
| Keep the full-size reproducer              | The defect hides among irrelevant state             | Minimize until only the causal input remains |

## Verification checklist

- [ ] Supplied failing case, minimized case, and working control are all recorded
- [ ] Concrete intermediate values are shown in order to the decisive branch
- [ ] The first contract-violating transition is identified
- [ ] The highest value negative path and same-boundary recovery were exercised
- [ ] Before and after results are reported separately, with unrun checks labeled unavailable

Use [the maintained source map](references/sources.md) for the troubleshooting basis.
