---
name: mysql-engineering
description: Engineer MySQL and InnoDB schemas, indexes, transactions, replication, SQL modes, and operational compatibility. Use when the request specifically requires mysql, innodb, mysql query, mysql index; prefer a narrower child only when its boundary is established.
---

# Mysql Engineering

## Responsibility

Confirm MySQL version, SQL mode, character set/collation, InnoDB behavior, replication topology, and workload. Design composite indexes around leftmost-prefix access, understand next-key locking and isolation, and make timestamp/JSON/generated-column behavior explicit across versions.

Verification focus: Inspect EXPLAIN plans, lock contention, transaction boundaries, migration behavior, collation-sensitive queries, replica lag/compatibility, and realistic row distributions.

Failure boundaries: Do not assume PostgreSQL semantics transfer directly, ignore SQL modes or collations, depend on implicit type coercion, or add redundant indexes that amplify write cost.

## Hierarchy and routing

- Broader skills: relational-data-modeling.
- No narrower bundled child is declared.
- Required skills: verification.

## Decision rules

- Resolve MySQL version, storage engine, SQL mode, character set, and collation before relying on type, comparison, DDL, or locking behavior.
- Order composite indexes around actual equality, range, ordering, and covering needs. Leftmost-prefix behavior is a design constraint, not a reason to add every predicate column to one index.
- Treat InnoDB locking as index-dependent. Next-key and gap locking can change contention and phantom behavior, so transaction design must include the access path.
- Prefer explicit types and constraints over implicit coercion. Treat generated columns, JSON behavior, and timestamp semantics as version-sensitive features.
- Evaluate redundant indexes against write amplification, storage, and optimizer usefulness before retaining them.
- Classify retryable failures from documented error codes: retry a true deadlock or serialization conflict, not a lock wait timeout or an error matched only by message text, unless the supplied contract explicitly includes it.
- When exponential backoff is part of the retry contract, apply the delay outside lock ownership before redispatch, cap attempts, and test the cap. A declared delay that never executes is not backoff.
- On idempotency reuse, return the original outcome only for an identical request. Reject an existing transfer or operation identifier reused with conflicting parameters, and keep balances and ledger untouched on every failed path.
- Make concurrent locking tests actually overlap accesses, for example with per-account async mutexes, rather than two calls made sequential inside one resolved Promise; verify both lock directions and retry exhaustion.
- Separate modeled InnoDB behavior from live evidence: when only a fixture or emulator ran, state `liveMySQLVerified: false` and name the remaining live MySQL checks.

## Observable checks

- Capture `EXPLAIN` for representative parameters and distributions. `EXPLAIN ANALYZE` executes the supported statement, so use an authorized, bounded test environment where its load and effects are safe; do not treat it as a read-only plan preview.
- Verify composite-index use for both intended leftmost-prefix queries and important queries that omit leading columns.
- Reproduce concurrent transaction behavior for ranges that can trigger next-key or gap locks when contention matters.
- Test collation-sensitive comparisons, strict-mode failures, and migration behavior on the target MySQL version.
- Measure replica lag or topology behavior only when replication is in scope; documentation alone does not establish deployment behavior.

## Completion evidence

- Version, SQL-mode, collation, and storage-engine assumptions relevant to the decision.
- Representative plan and locking evidence for changed queries or indexes.
- Migration and compatibility results, with replication claims left explicit when unverified.

## Worked example

Input: speed up an order lookup filtered by tenant and status, sorted by creation time.

```text
Good: version, SQL mode, charset, and collation recorded first; composite index ordered tenant, status, created_at to serve equality then ordering; EXPLAIN shows the index with plausible row estimates against a realistic distribution; a constrained EXPLAIN ANALYZE run in a bounded test environment confirms actual rows.
Bad: one index per predicate column, reliance on implicit date/string coercion, and a PostgreSQL-style assumption that a missing-leading-column query still uses the composite.
```

## Verification checklist

- [ ] MySQL version, storage engine, SQL mode, charset, and collation recorded before relying on semantics
- [ ] Composite index order justified by equality, range, ordering, and covering needs; leftmost-prefix limits checked
- [ ] Redundant indexes evaluated against write amplification and optimizer benefit before retention
- [ ] EXPLAIN captured for representative parameters and distributions; EXPLAIN ANALYZE used only where execution is authorized and bounded
- [ ] Implicit coercion avoided; generated columns, JSON, and timestamp behaviour verified on the target version
- [ ] Locking checked where contention matters: next-key and gap-lock behaviour reproduced in concurrent transactions
- [ ] Collation-sensitive comparisons and strict-mode failures tested on the target version
- [ ] Replica lag or topology claims marked unverified unless measured in that environment

## Common mistakes and rationalizations

| Excuse                                       | Reality                                                                                            |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| "It worked in PostgreSQL, so MySQL matches." | Locking, coercion, collation, and optimizer rules differ. Verify on the target version and mode.   |
| "EXPLAIN ANALYZE is just a detailed plan."   | It executes the statement. Use an authorized, bounded environment.                                 |
| "Add every predicate column to one index."   | Leftmost-prefix rules mean trailing columns may never be reachable. Order from the access pattern. |
| "Implicit conversion makes types flexible."  | Coercion hides index and comparison defects. Use explicit types and constraints.                   |
| "More indexes, faster queries."              | Redundant indexes amplify write cost and storage. Prove optimizer benefit per index.               |

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
