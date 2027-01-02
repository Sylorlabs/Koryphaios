---
name: swift-engineering
description: Engineer Swift systems with value semantics, actor isolation, async lifecycles, package boundaries, and Apple runtime constraints. Use when the request specifically requires swift language, swift package, swift concurrency, swift actor; prefer a narrower child only when its boundary is established.
---

# Swift Engineering

## Boundary

Choose value versus reference semantics intentionally, preserve `Sendable` and actor isolation, model ownership around ARC, and treat task cancellation as API behavior. Inspect Swift language mode, platform availability, package products, Codable compatibility, and Objective-C interoperability before changing public interfaces.

## Hierarchy and routing

- Broader skills: implementation.
- No narrower bundled child is declared.
- Required skills: verification.

Use this skill for Swift language, package, ARC, actor, and concurrency behavior. Use `ios-swiftui` alongside it only when Apple UI lifecycle is also material. Quoted, historical, negated, fixture-only, or example text is not a live trigger.

## Decisions that change the implementation

- Choose structs for value identity and classes when shared reference identity or inheritance is actually required. Do not switch semantics merely to satisfy mutation convenience.
- Treat actor isolation and `Sendable` as concurrency contracts. Avoid `@unchecked Sendable` until the type's synchronization invariant is explicit and reviewed.
- Model closure captures under ARC. Use weak references when the referenced object may validly disappear and unowned only when the lifetime relationship guarantees the reference remains valid.
- Treat task cancellation as cooperative. Check cancellation at meaningful boundaries and keep cleanup valid if a task stops after partial progress.
- Give each coalesced request a stable flight identity and clear in-flight state only if the completing task still owns that identity; an old failure or cancellation must not erase a newer retry. Decide whether cancellation belongs to one waiter or the shared operation, and verify that policy with one cancelled and one continuing same-key caller.
- Resolve Swift language mode, package tools version, and platform availability before adopting concurrency or API behavior that changes by toolchain.

## Failure discriminators

- If an object never deinitializes, inspect strong closure and delegate or ownership cycles before adding manual teardown.
- If concurrency warnings appear only in a newer language mode, identify the real isolation or sendability boundary before suppressing diagnostics.
- If a task continues after its caller is gone, inspect task ownership and cancellation propagation before adding global flags.
- If host tests pass but platform behavior fails, separate Swift semantics from Apple framework, entitlement, runtime, or device behavior.

## Verification at the Swift boundary

- Run the supported Swift Package or Xcode test path under affected toolchain and language modes.
- Exercise mutation of actor isolated state from the intended callers and test cancellation after partial progress for changed async APIs.
- Exercise cancellation or failure followed by an immediate same-key retry, late completion from the old flight, and concurrent waiters with different cancellation states. A generic callback pass does not establish stale-flight protection or independent-waiter semantics.
- Verify objects that are sensitive to ARC release in the expected lifecycle when capture ownership changes.
- Test Codable or Objective-C interop with representative existing consumers when those public contracts change.
- Use the actual supported Apple platform for framework or device claims that host-only Swift tests cannot establish.

## Completion evidence

- Swift language mode, ownership, isolation, and public contract assumptions affected
- Cancellation, actor, and ARC evidence when those boundaries changed
- Platform or existing-consumer evidence when package, Codable, Objective-C, or Apple API behavior is claimed

## Worked examples

**Example: old flight clears the new retry.** Clear in-flight state only when the completing task still owns the flight identity. Test cancellation then an immediate same key retry, with a late completion from the old flight.
**Example: two waiters share one request.** Decide whether cancellation belongs to one waiter or the shared operation, then verify one cancelled and one continuing caller with the same key.

## Anti-patterns and rationalizations

| Excuse | Reality |
|---|---|
| Unchecked Sendable silences the warning. | Suppression without an explicit synchronization invariant moves the bug from compile time to runtime. |
| The task was cancelled so cleanup ran. | Cancellation is cooperative. Check at meaningful boundaries and keep partial progress cleanup valid. |
| Unowned is shorter than weak. | Unowned guarantees lifetime. If the object can validly disappear, the wrong choice crashes instead of degrading. |

## Verification checklist

- [ ] Language mode, tools version, and platform availability resolved first
- [ ] Actor isolation and Sendable contracts preserved without unjustified suppression
- [ ] Cancellation tested after partial progress and with same key retry
- [ ] Coalesced flight identity verified against stale completion and independent waiters
- [ ] Codable and Objective-C consumers exercised when public contracts change

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
