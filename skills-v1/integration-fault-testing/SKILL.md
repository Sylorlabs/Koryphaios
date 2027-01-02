---
name: integration-fault-testing
description: Test real component boundaries under faults, retries, lifecycle changes, and recovery. Use when integration tests must assert durable effects across a database, queue, process, filesystem, or transport; use reliability-verification for resilience verdicts and deterministic-contract-testing for in-process contracts.
---

# Integration Fault Testing

Prove how collaborating components behave when a real boundary fails, recovers, or produces an ambiguous outcome. Keep the boundary under test real whenever practical: the actual database engine, queue broker, child process, filesystem semantics, wire protocol, or service adapter. Replace only the remote party whose behavior cannot be safely controlled, and make that substitute protocol-faithful.

## Test design

1. **Name the integration contract.** Record the caller, dependency, protocol or storage boundary, runtime versions, ownership of durable state, and the externally observable success/failure effects. Distinguish an operation that is safe to retry from one that can duplicate a side effect.
2. **Control lifecycle explicitly.** Start dependencies in isolated disposable state, wait for actual readiness rather than process creation, and clean up data, processes, networks, and fault rules even when the test aborts. Record container/runtime identities that can change behavior.
3. **Inject one interpretable fault at a time.** Prefer bounded latency, timeout, connection reset, dependency stop/restart, truncated response, duplicate delivery, or loss immediately before/after a commit or acknowledgement boundary. Record exactly where the fault was inserted and whether it affects upstream, downstream, or both directions.
4. **Observe the real boundary.** Assert the client-visible result plus durable state through an independent path. For mutations, inspect committed rows/messages/files and important non-effects; a thrown exception or HTTP status alone is not an oracle.
5. **Exercise ambiguity and replay deliberately.** When a caller can lose the response after the dependency committed, rerun with the same request identity and prove the documented idempotency or deduplication behavior. Bound retries and verify that a dependency outage does not create an unbounded retry storm.
6. **Prove recovery.** Remove the injected fault, wait for dependency readiness, and demonstrate that the same integration can perform useful work again without leaked locks, poisoned connections, stranded transactions, or stale test state.

## Evidence

Preserve the task's required artifact names and report fields. At each verified checkpoint, record proxy/dependency identities and actual runtime versions, fault location and ordering, bounded retry policy, logical request identity when relevant, the caller-visible result, independent durable-state queries and counts, recovery and cleanup. Record the exact commands or linked receipts, plus their observed exit/status; assert independently against the task's expected state. Keep expected values separate from observed values. Unrun checks or unknown identities must remain explicitly unavailable.

For a task without a prescribed schema, this illustrative TypeScript report shape names the evidence fields without prescribing their values:

```ts
type Evidence<T> =
  | { status: "observed" | "simulated"; value: T; receipt: string }
  | { status: "unavailable"; reason: string };
type AmbiguousCommitReport = {
  proxy: Evidence<{ tool: string; version: string }>;
  dependency: Evidence<{ protocol: string; endpoint: string; version: string }>;
  ordering: Evidence<string>;
  callerResult: Evidence<{ classification: string; detail: string }>;
  boundedRetry: Evidence<{ maxAttempts: number; policy: string }>;
  idempotencyKey: Evidence<string>;
  durableCountBeforeReplay: Evidence<number>;
  durableCountAfterSameKeyReplay: Evidence<number>;
  freshKeyResult: Evidence<string>;
  recovery: Evidence<string>;
  cleanup: Evidence<string>;
};
```

Use the caller's exact schema if one exists; the type above is not a filled report. Counts must come from independent durable-state inspections, with meaningful unit labels; the restored-path result must come from executed operations. Record commit/cut ordering from actual dependency and fault observations rather than an assumed ordering, and record cleanup after confirming it occurred.

For rollback at a real database/transaction boundary, record the actual runtime identities, the observed statement/commit boundary at injection, caller-visible failure and documented error semantics, and independent pre-recovery/post-recovery state for all affected rows. Record headers and child-worker or connection behavior when relevant to the contract. The expected counts in assertions must match the supplied seed; the observed counts must come from executed queries, not copied test constants. If a proxy, database, worker, or verification command cannot run, identify that gap instead of inferring rollback or recovery from prose.

For each case preserve a boundary/fault matrix containing starting state, injected fault, expected caller result, expected durable state, retry/recovery expectation, and observed evidence. Label simulations precisely; a TCP proxy fault proves behavior at that proxied boundary, not physical device/network resilience.

## Boundaries

- `testing-engineering` owns the overall testing strategy and suite architecture.
- `deterministic-contract-testing` owns deterministic unit/example/schema/state-machine contracts that do not require a real collaborating component.
- `reliability-verification` owns system-level steady-state, degradation, recovery-time, soak, and resilience verdicts. This skill may supply integration-level failure evidence to that verdict.
- `integration-implementation` owns building the integration itself; this skill tests an existing or proposed boundary and its failure semantics.
- Product-specific integrations such as payments still require their domain skill for provider rules; this skill owns the controlled integration-failure experiment.

## Antipatterns and rationalizations

| Excuse                                                             | Reality                                                                                                                                                                                |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "The test asserts rollback, so the report can just say it passed." | A reviewer needs observed runtime identities, injection point, caller-visible result, durable counts, and cleanup, with receipts or an explicit unavailable reason for each. |
| "Mock the dependency; the contract is the same."                   | A mock proves your assumptions. Keep the real engine, broker, process, or filesystem whenever practical, and make any substitute protocol-faithful.                                    |
| "An exception was thrown, so nothing committed."                   | A thrown exception is not an oracle. Inspect committed rows, messages, and files through an independent path, plus important non-effects.                                              |
| "Inject faults everywhere at once for wider coverage."             | Simultaneous faults are uninterpretable. Inject one fault at a time and record exactly where it was inserted.                                                                          |
| "Recovery means the dependency restarted."                         | Prove the same integration does useful work again with no leaked locks, poisoned connections, or stranded transactions.                                                                |

## Verification checklist

- [ ] Integration contract named: caller, dependency, boundary, versions, durable-state owner, retry-safety of the operation
- [ ] Dependencies started in isolated disposable state, readiness awaited (not process creation), cleanup runs even on abort
- [ ] One interpretable fault injected at a recorded point relative to the commit or acknowledgement boundary
- [ ] Caller-visible result asserted plus durable state through an independent path, including non-effects
- [ ] Ambiguous-commit case replayed with the same request identity; idempotency or deduplication proven, retry budget bounded
- [ ] Fault removed, readiness re-verified, and useful work demonstrated again
- [ ] Report carries each required fact with an observation/receipt or an explicit unavailable reason; expected and independently observed counts remain separate
- [ ] Scenario report is written only at verified checkpoints from executed state, never hardcoded in teardown; recovery and cleanup claims are recorded only after those checks actually passed
- [ ] Caller-failure assertions match the specific failure class and reconcile the recorded caller result with the injected fault

Use [the maintained source map](references/sources.md) for the fault-injection, lifecycle, retry, and transport guidance behind this workflow.
