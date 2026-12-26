---
name: feature-implementation
description: Implement new end to end behavior through existing product and system boundaries. Use when the request specifically requires a new feature, added support, or an implemented capability; prefer a narrower child only when its boundary is established.
---

# Feature Implementation

Deliver the requested behavior as a vertical slice through existing contracts, including material error and recovery paths. Keep the requested outcome as the scope boundary.

## Establish the task contract

Before editing, read repository instructions, maintained contracts, acceptance criteria, and named evidence artifacts. Preserve exact artifact names, interfaces, fields, result vocabulary, and machine formats. Verify every required artifact exists before completion.

Use the narrowest existing contract. Keep it unchanged unless acceptance criteria prove it insufficient. For resume and recovery, adapt client state around the authoritative server protocol before changing that protocol. Treat unrequested server changes as regressions. Do not make local resume metadata a new precondition for operations already valid against the server.

## Implement the vertical slice

Preserve caller visible error identity when the contract distinguishes missing, denied, conflict, expired, cancelled, or invalid. Do not collapse required outcomes to fit a generic convention. Keep denied or failed operations nonmutating unless the contract says otherwise.

Keep internal and caller semantics distinct. Server state determines what committed, while the client returns the caller vocabulary. Keep resume metadata bounded and reconcile it after reopen. Do not leak an internal state label into a caller result.

If the requested mechanism fails, diagnose the cause. Do not silently replace it with a fallback, reduced behavior, different implementation, or unrelated refactor and report success.

Once implementation is authorized, continue through the requested change and relevant verification without asking for the same approval again.

## Prove completion

Add executable regressions for new transitions and the most consequential invalid, denied, partial, compatibility, interruption, or recovery path. For resumable work, reopen through a new client instance and verify the caller visible result.

Record the broader `implementation` boundary, selected or rejected specialist, verification scope, and observed recovery evidence in the exact handoff artifact required by the task.

Do not claim completion from compilation, a screenshot, a happy path example, source documentation, or an unverified fallback when runtime evidence is available and required.

## Worked example

Input: "Add bulk export to the reports page, reusing the existing export permission."

Output: read the maintained contracts and acceptance criteria first, then implement one vertical slice through the existing permission, job and download boundaries rather than a parallel path. Preserve visible to callers error identity (denied, conflict, failed) instead of collapsing outcomes into a generic failure. Add an executable regression for the new transition plus the consequential denied and partial failure paths, reopen through a fresh client instance where resume is involved, and record the handoff in the artifact the task names. Compilation or a happy path screenshot is not completion evidence.

## Antipatterns

| Temptation                                                                             | Reality                                                                                          |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Build a parallel path instead of the narrowest existing contract                       | Divergence creates a second behavior to maintain and breaks invariants the contract already owns |
| Collapse distinct errors (denied, missing, conflict, expired) into one generic failure | Callers cannot act on a collapsed outcome; preserve the contract vocabulary                      |
| Silently substitute a fallback when the requested mechanism fails                      | Diagnose the cause; a reduced substitute reported as success is a false completion               |
| Change the server protocol to suit client resume state                                 | Adapt client state around the authoritative protocol unless criteria prove it insufficient       |
| Claim done from compilation or a happy path example                                    | Prove the transition and its negative paths at runtime                                           |

## Completion checklist

- [ ] Task contract, acceptance criteria and required artifacts were read before editing, and exact names and formats are preserved.
- [ ] The slice runs through existing boundaries with the narrowest sufficient contract, unchanged unless criteria prove otherwise.
- [ ] Visible to callers error identity is preserved and denied or failed operations stay nonmutating unless the contract says otherwise.
- [ ] Regressions cover the new transition and the consequential invalid, denied, partial or recovery path.
- [ ] Resume or recovery, where relevant, was verified by reopening through a new client instance.
- [ ] The handoff records the broader boundary, specialist chosen or rejected, verification scope and observed evidence.

Use [the maintained source map](references/sources.md) for facts that depend on a version and for source conflicts.
