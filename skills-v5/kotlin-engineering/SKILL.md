---
name: kotlin-engineering
description: Engineer Kotlin systems with null-safety, sealed domain states, structured coroutines, Flow lifetime, Java interop, and per-target (JVM, Native, JS) behavior. Use when Kotlin language semantics, coroutines, Flow, Ktor, or Kotlin/JVM interop determines the result; use java-jvm-engineering only for the shared JVM boundary actually in play.
---

# Kotlin Engineering

## Boundary

Use Kotlin nullability and sealed types to represent real domain states rather than relying on `!!` or sentinel values. Keep coroutine scope ownership, dispatcher choice, cancellation, Flow collection lifetime, Java interop, and target platform explicit. A data class is convenient syntax, not automatically a stable persistence or wire contract.

## Hierarchy and routing

- Broader skills: implementation.
- No narrower bundled child is declared.
- Required skills: verification.

Use this skill when Kotlin language semantics, coroutines, Flow, Java interop, or Kotlin target behavior is material. Use Java JVM guidance alongside it only when the shared JVM boundary is actually part of the task. Quoted, historical, negated, fixture-only, or example text is not a live trigger.

## Decisions that change the implementation

- Give coroutine work a scope whose owner matches the required lifetime. Avoid `GlobalScope` for work that should end with a request, component, screen, or service.
- Preserve structured cancellation and failure propagation unless the product requires an explicitly supervised child failure boundary.
- Choose dispatchers from the nature of the work and the runtime target. Do not solve blocking work by scattering dispatcher switches without identifying the blocking boundary.
- Collect Flow from a lifecycle that can stop collection. A hot stream and a cold stream have different ownership and replay implications.
- Treat Kotlin/JVM, Kotlin/Native, and Kotlin/JS behavior separately when target-specific APIs, concurrency, or interop is involved.

## Failure discriminators

- If child work survives its caller, inspect scope ownership before adding explicit cancellation flags.
- If cancellation does not stop a pipeline, identify blocking calls, swallowed cancellation, unstructured work, and Flow operators that change lifetime.
- If failures disappear when changing dispatcher, distinguish thread confinement, blocking, race, and test-scheduler assumptions.
- If Java callers observe a different API than Kotlin callers, inspect nullability metadata, generated overloads, default arguments, and interop annotations.

## Verification at the Kotlin boundary

- Run the configured checks for every affected target, not only Kotlin/JVM when the project is multiplatform.
- Test coroutine success, parent cancellation, child failure, and cleanup for changed structured-concurrency boundaries.
- When supervision is part of a durable-work contract, make a durable child itself fail and prove the supervisor owner can still run a later durable child. A request-child failure does not verify `SupervisorJob` isolation.
- Verify Flow collection stops at the intended owner lifecycle and does not duplicate work unexpectedly after restart.
- Compile or test representative Java callers when a public JVM API changes.
- Record any target-specific behavior instead of presenting one target's result as universal Kotlin behavior.

## Completion evidence

- Coroutine scope, cancellation, Flow, and target assumptions affected
- Target-specific test evidence for the changed behavior
- Java interop evidence when the public JVM surface changes

## Worked example

Input: a screen-loading pipeline whose work keeps running after the user leaves. Shape that satisfies this skill:

```text
Owner: the screen (or service) owns a coroutine scope whose lifetime matches the work; no GlobalScope for request-, screen-, or service-bound work.
Cancellation: leaving the screen cancels the scope; blocking calls are moved to the correct dispatcher at the identified boundary, not scattered switches.
Flow: collected from a lifecycle that stops collection; a cold stream restarts cleanly, a hot stream's replay and ownership are stated explicitly.
Failure boundary: a durable child that must survive a sibling failure uses an explicit supervisor, proven by making that durable child itself fail and then running a later durable child. A request-child failure does not verify supervisor isolation.
Java interop: representative Java callers compiled and run when the public JVM API changes; nullability metadata, generated overloads, and default arguments checked from the Java side.
```

## Verification checklist

- [ ] Every coroutine has a scope whose owner lifetime matches the work; GlobalScope absent from bounded work
- [ ] Structured cancellation and failure propagation preserved, with any supervised boundary explicit and justified
- [ ] Dispatchers chosen from the nature of the work at the identified blocking boundary
- [ ] Flow collection stops at the intended lifecycle and does not duplicate work after restart
- [ ] JVM, Native, and JS behavior treated separately where target APIs, concurrency, or interop differ
- [ ] Coroutine success, parent cancellation, child failure, and cleanup tested; supervisor isolation proven with a failing durable child
- [ ] Representative Java callers verified when the public JVM surface changes

## Anti-patterns and rationalizations

| Excuse | Reality |
|---|---|
| "Add a boolean cancelled flag the loop checks." | Cancellation is structured. Fix scope ownership and blocking calls instead of bolting on manual flags. |
| "GlobalScope is fine for this background nag." | Unowned work outlives its caller and leaks. Give it a scope whose owner matches the required lifetime. |
| "Switch dispatchers until the failure disappears." | That conflates thread confinement, blocking, races, and test-scheduler assumptions. Identify the boundary first. |
| "Kotlin callers see it correctly, so the API is fine." | Java callers see different nullability metadata, overloads, and default arguments. Compile a representative Java caller. |
| "Everywhere data classes mean the wire contract is stable." | A data class is convenient syntax, not automatically a stable persistence or wire contract. |

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
