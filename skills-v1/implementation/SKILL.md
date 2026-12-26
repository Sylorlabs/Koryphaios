---
name: implementation
description: Implement a concrete code change in an existing repository when the requested behavior and system boundary are already understood. Use when direct code mutation is requested; specialized feature, refactor, or integration skills may compose beneath this implementation discipline.
---

# Implementation

Turn an already-understood change request into the smallest coherent repository change that satisfies the stated acceptance criteria.

## Work from the repository contract

- Inspect the relevant call path, types, tests, local instructions, and existing conventions before editing.
- Reuse established abstractions and integration points. Do not create a parallel architecture merely because it is locally convenient.
- Keep the patch conceptually focused. Include every coupled change required for correctness, but separate unrelated cleanup or refactoring.
- Preserve user-owned and unrelated work in a dirty worktree.

## Make the change complete

Trace the requested behavior through the surfaces it actually affects: inputs, state, outputs, errors, persistence, configuration, and tests. A small implementation is still incomplete if one required contract is left inconsistent.

When the request exposes a material failure or recovery path, handle it inside the existing design rather than adding speculative machinery. Do not invent compatibility promises that the repository does not make.

## Verify observable behavior

Run the narrowest meaningful checks that exercise the changed contract, then broaden verification when the impact justifies it. Report the actual diff and observed checks; do not substitute code inspection for runtime evidence when behavior can be exercised.

## Routing boundary

Use a more specific implementation skill alongside this parent discipline when it owns the task:

- `feature-implementation` for a new end-to-end capability or user-visible behavior.
- `refactor-implementation` when preserving behavior while restructuring internals is the primary goal.
- `integration-implementation` when the core work is connecting components or an external provider across a contract boundary.
- `debugging` when the task begins with an unexplained failure whose root cause must first be established.

This skill can compose with a specialized implementation child or a domain skill such as frontend, backend, or language engineering; it owns disciplined execution of the concrete change, not the child/domain-specific rules. Do not select it for explanation-only, planning-only, or research-only requests with no code mutation.

## Workflow

1. **Confirm the request is already understood.** Behavior and system boundary are settled, acceptance criteria are named, and the work is a concrete repository change. If the root cause is unexplained, route to `debugging` first; if only a plan is wanted, stop before editing.
2. **Read the contract.** Call path, types, tests, local instructions, and conventions around the change site; note user-owned work in a dirty worktree and leave it alone.
3. **Reuse before inventing.** Established abstractions and integration points first; a parallel architecture created for local convenience is a defect, not a shortcut.
4. **Scope the patch.** Smallest coherent change that satisfies the criteria, including every coupled surface (inputs, state, outputs, errors, persistence, configuration, tests), with unrelated cleanup kept out.
5. **Verify, then report the diff.** Narrowest meaningful checks on the changed contract first, broader when impact justifies it, and an honest report of what ran.

## Worked example

Situation: "add a `dry_run` flag to the import command" in a repo where unspecified behavior would be invented easily.

- Contract read: the import command already has a `--confirm` gate and a service-layer transaction; the flag belongs at the command layer, mapping to a service parameter that skips the commit but still validates and reports counts.
- Change: flag parsing, service parameter threaded through the existing transaction boundary, one coupled test for dry-run non-effects, and help text. No new abstraction, no drive-by cleanup of the adjacent parser.
- Verification: run the import in dry-run against a fixture and read the store back to prove zero rows written, then run without the flag and prove rows landed once. Both results are reported with the actual diff.

## Common rationalizations

| Excuse | Reality and correction |
|---|---|
| "While I am in this file, I will tidy the neighbor" | Unrelated cleanup widens review and risk. Keep the patch conceptually focused and list drive-by fixes as separate follow-ups. |
| "A new helper makes this cleaner" | A parallel abstraction duplicates an established one. Reuse the existing integration point unless the task justifies a new seam. |
| "The code compiles, so it works" | Compilation is not behavior evidence. Exercise the changed contract at runtime and read the resulting state back. |
| "I will invent a sensible default for the unspecified case" | Invented compatibility promises outlive the task. Handle specified failure and recovery paths; flag genuine unknowns instead of papering over them. |
| "The dirty files were probably stale, so I tidied them" | User-owned work is not yours to clean. Preserve it and work around it. |

## Verification checklist

- [ ] The relevant call path, types, tests, and local instructions were read before editing, and the routing boundary (feature, refactor, integration, debugging) was settled.
- [ ] The change reuses established abstractions and includes every coupled surface the behavior touches.
- [ ] Unrelated work, including user-owned dirty-worktree changes, is preserved untouched.
- [ ] The narrowest meaningful checks exercise the changed contract at runtime, broadened when impact justifies it.
- [ ] Failure and recovery behavior in scope is exercised, not only the nominal path.
- [ ] The report shows the actual diff and observed check results, with unavailable checks named.

Use [the maintained source map](references/sources.md) for the evidence behind the small-coherent-change and verification guidance.
