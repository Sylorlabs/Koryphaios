---
name: postgres-engineering
description: Engineer PostgreSQL schemas, queries, transactions, indexes, extensions, replication, and operational behavior. Use when the request specifically requires postgresql, postgres query, postgres index, psql; prefer a narrower child only when its boundary is established.
---

# Postgres Engineering

## Responsibility

Confirm PostgreSQL version, schema ownership, isolation needs, extension availability, and workload. Use constraints, partial/expression indexes, generated columns, JSONB, CTEs, locks, advisory locks, and advanced types only when they match the invariant and access pattern. Inspect MVCC and vacuum implications for paths with heavy write traffic.

Verification focus: Use EXPLAIN with representative parameters/data, test lock and transaction behavior, migration rollback or forward recovery, constraint violations, and statistics similar to production. Validate replicas/extensions separately when relevant.

Failure boundaries: Do not cargo-cult indexes, trust estimated plans without data context, hold transactions across external work, or use serializable isolation without handling retries.

## Hierarchy and routing

- Broader skills: relational-data-modeling.
- No narrower bundled child is declared.
- Required skills: verification.

## Decision rules

- Resolve the PostgreSQL major version, extension availability, schema ownership, transaction isolation, and workload before selecting version-sensitive syntax or behavior.
- Encode durable invariants with native constraints when PostgreSQL is the authority. Use application checks as additional context, not a replacement for database-enforced uniqueness or referential rules that must survive all writers.
- Design indexes from actual predicates, ordering, selectivity, and write cost. Partial and expression indexes are conditional tools for stable predicates or expressions, not default patterns.
- Read plans as estimates plus runtime evidence. Cardinality estimates, actual rows, buffer activity, parameter sensitivity, and table statistics all matter before attributing a performance cause.
- Keep transactions as short as the invariant allows. If serializable isolation is selected, design for serialization failures and retries rather than treating them as exceptional bugs.

## Observable checks

- Use `EXPLAIN` with representative parameters and `EXPLAIN ANALYZE` only when executing the statement is safe. Capture actual rows and buffer evidence when performance claims depend on them.
- Verify constraint violations directly for uniqueness, nullability, checks, and foreign-key behavior that the change relies on.
- Exercise concurrent transactions for the isolation or lock behavior being claimed, including serialization retry behavior when relevant.
- Test migration forward recovery or rollback strategy against a realistic prior schema and data shape.
- Validate extension, replica, vacuum, and production-statistics claims separately; source documentation does not prove those deployment conditions.

## Completion evidence

Tie each claimed invariant to an executed database result or an explicit unavailable status. Keep schema changes, constraint rejection, concurrent transaction outcomes, representative query plans and migration recovery distinct. A model of database behavior cannot establish PostgreSQL lock semantics or plan performance. Document the relational design boundary and why PostgreSQL specific mechanisms are needed; do not imply unobserved replicas, extensions or production statistics were checked.

For bounded artifacts, preserve the task’s declared evidence-category names and required numeric quantities. Distinguish requested worker count from the actual number and observed overlap covered by the executed check; a requirement for 20 concurrent workers is not a receipt proving that 20 workers participated. Use the declared `constraint` or `concurrent` categories when required and link each observed result to the actual runtime/command. Record the candidate-visible command result, or mark it blocked/unrun with the specific dependency, access, or permission reason. Candidate-shell limitations alone do not establish evaluator-managed PostgreSQL or Docker availability or absence; if that separate runtime has no receipt, mark its status unknown/unverified.

- PostgreSQL version and invariant decisions tied to schema and workload evidence.
- Representative plans, constraint checks, and concurrency or migration results for the changed boundary.
- Explicit deployment-only unknowns for replicas, extensions, vacuum behavior, and production statistics.

## Worked example

A uniqueness invariant that must survive every writer is encoded as a native constraint, with the application check kept only as a friendlier error path. A new partial index is justified by the actual predicate and selectivity from `EXPLAIN ANALYZE` on representative parameters, not added because the column "looks queried a lot". The migration is tested against a realistic prior schema with forward recovery, and a concurrent-transaction check exercises the isolation the change claims, including serialization retry where serializable isolation is used. Replica, extension, and production-statistics claims that were not observed are reported as deployment-only unknowns, not as checked.

## Verification checklist

- [ ] PostgreSQL major version, extension availability, schema ownership, isolation, and workload are resolved before version-sensitive choices
- [ ] Durable invariants are enforced by native constraints where PostgreSQL is the authority, not only by application checks
- [ ] Indexes are designed from actual predicates, ordering, selectivity, and write cost; partial and expression indexes are conditional, not defaults
- [ ] Plans are read with representative parameters and data; `EXPLAIN ANALYZE` runs only when executing the statement is safe
- [ ] Concurrent transactions exercise the claimed isolation or lock behavior, with serialization retries handled where relevant
- [ ] Migration forward recovery or rollback is tested against a realistic prior schema, and unobserved deployment claims are labeled unavailable

## Anti-patterns and rationalizations

| Temptation | Reality |
|---|---|
| "Add an index on every queried column" | Cargo-cult indexes tax writes; design from predicates, selectivity, ordering, and write cost |
| "The estimated plan looks fine" | Estimates without data context mislead; read actual rows, buffers, and parameter sensitivity |
| "Hold the transaction open while calling the external service" | Long transactions hold locks and bloat MVCC; keep them as short as the invariant allows |
| "Serializable isolation, retries are rare bugs" | Serialization failures are expected under contention; design the retry path, do not treat it as exceptional |
| "Application checks enforce uniqueness" | Only database constraints survive all writers; application checks are extra context, not the enforcement |
| "Docs describe this extension behavior, so it is verified" | Source documentation does not prove the deployment condition; validate extensions and replicas separately |

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
