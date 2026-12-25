---
name: relational-data-modeling
description: Design relational schemas around invariants, keys, normalization, lifecycle, transactions, and query access patterns. Use when the request specifically requires relational schema, database schema, foreign key design, normalization database; prefer a narrower child only when its boundary is established.
---

# Relational Data Modeling

## Responsibility

Start from entities, identities, invariants, lifecycle, cardinality, ownership, retention, and access patterns. Encode durable constraints in the database when it is the authority, normalize by default, and denormalize only with an explicit consistency and refresh contract. Treat nullability and time as domain decisions.

Verification focus: Validate representative inserts, updates, deletes, concurrent transactions, migrations, uniqueness, referential integrity, and high-value query plans against realistic data shapes.

Preflight the actual database engine, version, isolation behavior, existing schema, and required parent tables before choosing DDL or interpreting a failed check. Keep engine-specific syntax and claims in the selected child skill. A migration is valid only when its intermediate and final rows satisfy the declared invariants; for temporal rows, explicitly resolve legacy timestamps and constraint ordering before creating indexes or checks. Do not describe expected SQL behavior as observed execution.

Failure boundaries: Do not use JSON columns to postpone every modeling decision, rely solely on application validation for database invariants, or choose surrogate keys without understanding natural uniqueness.

## Hierarchy and routing

- Broader skills: backend-engineering.
- Narrower children: mysql-engineering, postgres-engineering, sqlite-engineering.
- Required skills: verification.

## Decision rules

- Model identities, ownership, lifecycle, cardinality, nullability, time semantics, and deletion behavior before selecting tables or columns.
- Encode invariants at the database boundary when every writer must obey them. Distinguish natural uniqueness from the choice of a surrogate primary key so both are represented when needed.
- Normalize to make each durable fact have a clear authority. Denormalize only when a measured access need justifies an explicit refresh, consistency, and repair contract.
- Use foreign keys when the database owns the referenced relationship and lifecycle. Define cascade, restrict, set-null, or application-managed deletion from domain semantics rather than convenience.
- Treat JSON columns as appropriate for genuinely flexible or opaque subdocuments, not as a substitute for known relational invariants that need queryability and constraints.

## Observable checks

- Attempt representative valid and invalid inserts, updates, and deletes to prove uniqueness, nullability, checks, and referential behavior.
- Exercise concurrent writes for invariants that can race, using the target engine's transaction semantics.
- Run migrations from realistic prior schemas and verify both data preservation and constraint establishment.
- Establish prerequisite tables and representative legacy rows in the verification environment; distinguish a blocked setup from a passing constraint test.
- Validate migration/backfill data before enabling each dependent constraint or unique index, and record the ordering used.
- Inspect high-value query plans against representative data shapes after normalization, denormalization, or key changes.
- Record retention, deletion, timezone, and historical-model assumptions that are product decisions and cannot be proven from SQL documentation alone.

## Completion evidence

- Entity, identity, ownership, and invariant model with explicit denormalization contracts where used.
- Constraint, concurrency, migration, and representative query evidence for the engine in scope.
- Explicit product-semantic unknowns such as retention, deletion, or historical-time policy.

## Worked example

Modeling orders for a shop where each order has one customer and many lines:

- Identity: surrogate primary key `order_id` for joins, plus a natural unique constraint on the external order reference, because both are durable facts. The surrogate key does not replace natural uniqueness.
- Ownership and lifecycle: line rows are owned by their order. Deleting an order cascades to lines by domain rule; deleting a customer is restricted while orders exist. The cascade and restrict choices are recorded as domain decisions, not defaults.
- JSON boundary: line item snapshots are genuinely opaque display data, so a JSON column fits there. Discount eligibility, which must be queried and constrained, stays relational with checks.
- Preflight: confirm the actual engine, version, and prerequisite parent tables before writing DDL. Validate legacy rows (including timestamp normalization) before enabling each dependent constraint or unique index, and record the ordering used.

## Anti-patterns

| Excuse | Reality |
|---|---|
| "Put it in JSON, decide the model later" | JSON postpones modeling decisions that invariants need now. Known relational facts belong in constrained columns. |
| "Application validation enforces the invariant" | Another writer bypasses the application. Encode durable invariants in the database when it is the authority. |
| "Surrogate key exists, uniqueness is handled" | Natural uniqueness is a separate durable fact. Represent both when needed. |
| "Denormalize now, it will be faster" | Denormalization needs a measured access need plus an explicit refresh, consistency, and repair contract. |
| "Cascade deletes are convenient" | Deletion behavior comes from domain semantics. Choose cascade, restrict, set-null, or application-managed deliberately. |
| "Expected SQL behavior counts as a passing test" | Establish prerequisite tables and representative legacy rows, then observe constraint behavior on the target engine. |

## Verification checklist

- [ ] Entities, identities, ownership, lifecycle, cardinality, and deletion behavior modeled before table choices
- [ ] Natural uniqueness and surrogate keys both represented where each is a durable fact
- [ ] Durable invariants encoded at the database boundary for every writer that must obey them
- [ ] Denormalization justified by a measured access need, with a refresh and repair contract
- [ ] Engine, version, isolation behavior, and prerequisite tables confirmed before DDL
- [ ] Valid and invalid inserts, updates, and deletes exercised against uniqueness, checks, and referential behavior
- [ ] Concurrent writes exercised for invariants that can race, on the target engine
- [ ] Migration ordering recorded: data validated before each dependent constraint or index
- [ ] High-value query plans inspected on representative data shapes

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
