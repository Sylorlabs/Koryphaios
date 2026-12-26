---
name: functional-verification
description: Verify a feature against its acceptance contract across success, invalid input, persistence, and recovery. Use when functional verification, acceptance tests, or regression checks are needed; compose other verification specialties for security, accessibility, visual, or performance claims.
---

# Functional Verification

Establish whether the implemented behavior matches the contract a user or consuming system can observe. Start from stated requirements, acceptance criteria, existing public behavior, and the change's affected surfaces; do not infer success from implementation shape or from a green lower-level test alone.

## Verification loop

1. **Write the behavioral claims.** Convert the request into a compact acceptance matrix: precondition, action, expected observable result, durable state change, and failure result where relevant. Separate explicit requirements from inferred compatibility expectations.
2. **Use the real consumer boundary.** Exercise the supported command, API, UI flow, persisted artifact, or protocol surface at the narrowest level that still observes the claim. Internal calls are supporting evidence, not the oracle, when the public boundary can disagree.
3. **Cover the state transitions that matter.** Include the nominal path plus material boundaries: empty/maximum values, invalid input, repeated operation, partial progress, cancellation, persistence across reopen/restart, and recovery after an expected failure. Do not mechanically enumerate cases that cannot change the verdict.
4. **Inspect side effects independently.** For mutations, read the resulting state through an observable path distinct from the success response when practical. Confirm both intended effects and important non-effects such as `dry-run`, cancellation, rejection, or rollback.
   A new in-memory object is not evidence of persistence across a process restart. When the claim says reopen or restart, use the real store and a fresh process/consumer; otherwise label the persistence oracle unavailable and keep the verdict bounded to instance-lifecycle behavior.
5. **Preserve compatibility.** Re-run the nearest unchanged contract or regression that could plausibly be broken by the change. A new behavior passing while an adjacent existing behavior regresses is not a functional pass.
6. **Issue bounded verdicts.** Mark each acceptance claim confirmed, refuted, or inconclusive and attach fresh evidence. Distinguish a product failure from an unavailable environment or broken test instrument.

## Boundaries

- `verification` owns the overall claim-to-evidence completion verdict.
- `testing-engineering` owns designing durable new test coverage. Functional verification may run or minimally extend a fixture when needed to observe a claim, but it should not expand into a general suite redesign.
- `security-verification`, `accessibility-verification`, `reliability-verification`, `visual-verification`, and `performance-verification` own their specialized oracles. Compose them when the acceptance contract contains those claims rather than approximating them with generic functional checks.

Never report a mocked, simulated, stale, or internal-only observation as proof of a behavior that depends on a different real surface. Use [the maintained source map](references/sources.md) for the verification and acceptance guidance behind this workflow.
## Worked example

Situation: a file-import feature claims "import persists and skips duplicates on retry".

- Acceptance matrix (3 claims): (1) valid file imported once, visible through the public list API; (2) same file resubmitted returns the existing record and no second row; (3) malformed file is rejected with no partial rows and a retry after correction succeeds.
- Boundary: exercise the real import command and then read state back through the list API, not the importer's internal cache. Restart the process and re-list for claim 1 persistence.
- Verdicts: claim 1 confirmed only after the fresh-process read; claim 2 confirmed by row count read-back; claim 3 confirmed by zero rows after rejection plus success on correction. A green unit test over an in-memory store would leave claims 1 and 2 inconclusive.

## Common rationalizations

| Excuse | Reality and correction |
|---|---|
| "The unit tests pass, so the feature works" | A lower-level green test cannot observe a broken public boundary. Re-run the claim at the real consumer surface and read state back independently. |
| "I checked the success response body" | A success response is the actor reporting on itself. Confirm the durable effect through a distinct read path, and confirm the expected non-effects for rejection and rollback. |
| "The new object exists, so persistence works" | Instance lifetime is not restart persistence. Use the real store and a fresh process, or label the persistence oracle unavailable and bound the verdict. |
| "Edge cases are covered by the happy path" | Empty, maximum, invalid, repeated, cancelled, and recovery paths change verdicts. Include the transitions that could flip a claim, not a mechanical list. |
| "The environment was broken, so this is a pass" | A broken instrument is inconclusive, not a product failure and not a pass. Separate product defects from unavailable environment and say which. |

## Verification checklist

- [ ] Every acceptance claim is written as precondition, action, observable result, and durable effect before testing starts.
- [ ] Each claim was exercised at the real consumer boundary, not only through an internal call.
- [ ] Material transitions (invalid, repeated, cancelled, partial, restart, recovery) were covered where they could change a verdict.
- [ ] Side effects and non-effects were read back through a path distinct from the operation's own success response.
- [ ] The nearest unchanged contract was re-run and still passes.
- [ ] Each claim carries a confirmed, refuted, or inconclusive verdict with fresh evidence attached.
