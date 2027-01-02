---
name: mongodb-engineering
description: Engineer MongoDB document models, indexes, transactions, aggregation, sharding, and schema evolution around access patterns. Use when the request specifically requires mongodb, mongo collection, mongo aggregation, mongo index; prefer a narrower child only when its boundary is established.
---

# Mongodb Engineering

## Responsibility

Model documents around ownership, atomic update boundaries, cardinality, growth, and dominant access patterns. Decide embed versus reference explicitly, enforce validation where appropriate, and understand multikey indexes, aggregation memory, transactions, replica consistency, and shard-key consequences.

Verification focus: Inspect explain plans and index coverage, test document growth and migration, concurrent updates, transaction/retry behavior, read/write concern, and representative aggregation cardinalities.

Failure boundaries: Do not model every relation as embedded, use unbounded arrays, add indexes without write/storage cost analysis, or assume eventual consistency is acceptable without a product contract.

## Hierarchy and routing

- Broader skills: backend-engineering.
- No narrower bundled child is declared.
- Required skills: verification.

## Decision rules

- Choose embedding when data is owned and commonly read with its parent and the relationship can stay within document growth limits. Choose references when independent lifecycle, many-to-many relationships, or duplication costs dominate.
- Treat the single document as the default atomic write boundary. Use multi-document transactions only when an invariant genuinely spans documents and the operational cost is acceptable.
- Design indexes from concrete query predicates, sort order, cardinality, and multikey behavior. Account for index storage and write amplification before adding coverage.
- Make document growth, array bounds, schema validation, read concern, write concern, and shard-key assumptions explicit when they affect correctness or operability.
- Keep aggregation pipelines tied to representative cardinalities. A syntactically valid pipeline is not evidence that memory use, index use, or execution shape is acceptable.

## Observable checks

- Capture `explain` output for representative reads and aggregations and verify expected index use, examined-document counts, sort behavior, and stage shape.
- Exercise embedded and referenced updates at the actual atomicity boundary, including concurrent updates when lost-update behavior matters.
- Test migrations against realistic document sizes and array cardinalities, including documents near known growth limits.
- Verify configured read and write concerns, transaction retry behavior, and shard routing where those features are part of the design.
- Record any claim that depends on production distribution, cluster topology, or workload as unverified until measured in that environment.
- Use the exact baseline counts and plan values supplied by the fixture. Never restate a fixture-modeled explain as a live measurement or invent an examined-document count that conflicts with the supplied baseline. Label modeled baseline values as modeled and list live explain, statistics, and topology measurements explicitly as unverified.
- Keep every structured field consistent with its prose and with the chosen index: when a partial-index predicate does not apply to a neighboring query, mark `servedByChosenIndex` false and state the scan or blocking sort fallback rather than leaving the field true.
- Derive `sortCovered` from the actual index order and equality predicates. An equality prefix followed by the sort key can satisfy ordering without a blocking sort, so do not mark an index not sort-covered without checking the prefix.
- Keep concerns distinct: writeConcern governs durability acknowledgment, readConcern governs visibility and freshness, and neither substitutes for a transaction or an atomic single-document update boundary.

## Completion evidence

- Document-model decision with ownership, cardinality, growth, and atomicity rationale.
- Representative query or aggregation plans plus migration and concurrency results when applicable.
- Explicit unresolved evidence for cluster topology, production distribution, or claims that depend on the workload.

## Worked example

Input: store orders with line items read together on every order view.

```text
Good: line items embedded because they are owned, read with the parent, and bounded by a stated maximum; a unique index shaped to the tenant plus order-number query with sort order; explain output shows the index used with examined counts near returned counts; document near the growth limit tested with a migration script.
Bad: every customer relation embedded into one unbounded array, a compound index added per query without write-cost accounting, and a pipeline validated only for syntax.
```

## Verification checklist

- [ ] Embed versus reference decided from ownership, lifecycle, cardinality, and growth limits, stated explicitly
- [ ] Document growth and array bounds tested at realistic sizes and sizes in the worst case
- [ ] Atomicity boundary matches the design; multi-document transactions used only where an invariant spans documents
- [ ] Indexes derived from predicates, sort order, and cardinality, with storage and write amplification accounted
- [ ] Explain plans captured for representative reads and aggregations: index use, examined counts, sort and stage shape
- [ ] Concurrent updates exercised where lost updates matter; transaction retry behaviour verified if used
- [ ] Validation, read concern, write concern, and shard-key assumptions explicit where they affect correctness
- [ ] Claims about production distribution or topology marked unverified until measured in that environment

## Common mistakes and rationalizations

| Excuse                                         | Reality                                                                                               |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| "Embedding everything is fastest to query."    | Unbounded growth and duplication cost more than a reference. Bound the embedded data or reference it. |
| "The pipeline returns results, so it is fine." | Syntax-valid says nothing about memory, index use, or stage shape at real cardinalities.              |
| "Add an index for every slow field."           | Each index taxes writes and storage. Derive indexes from access patterns and measure.                 |
| "Transactions will fix the modelling."         | Transactions are costly; fix the atomicity boundary first and use them only across real invariants.   |
| "It worked on the sample dump."                | Sample cardinalities hide growth and multikey blowups. Test near stated limits.                       |

Use [the maintained source map](references/sources.md) for facts that depend on versions and for source conflicts.
