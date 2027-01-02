---
name: distributed-debugging
description: Debug failures spanning processes, services, queues, nodes, replicas, retries, or partial availability by reconstructing causal state across boundaries. Use when one logical operation crosses independent components and local evidence alone cannot establish where the contract first failed.
---

# Distributed Debugging

Start with one logical operation and correlate its stable identity across every relevant boundary: request/trace ID, message/event ID, entity/version, attempt number, deployment version, acknowledgement, and durable state transition. Normalize clocks only as supporting evidence; do not infer causality from timestamps alone when retries, buffering, or skew can reorder observations.

Model the delivery and consistency contract before diagnosing it. Distinguish accepted from durably recorded, sent from acknowledged, acknowledged from processed, attempted from committed, and current from stale/read-replica state. Test delay, loss, duplication, reordering, retries, partitions, stale reads, version skew, and partial dependency failure only where the system can actually exhibit them and the exercise is authorized. Prefer captured traces or isolated reproductions for diagnosis; a request to explain an outage does not authorize disrupting a live service.

Reconstruct the first boundary where the observed history becomes impossible under the intended contract. Compare evidence across services rather than trusting any one component's success log. When observability is insufficient, identify the smallest missing correlation/version evidence and add instrumentation only when authorized; do not invent a causal story from missing data.

For an authorized fix, correct the owning contract or state transition, then prove recovery behavior as well as the nominal path: retry/replay, idempotency, stale-state rejection, redelivery, failover, or reconciliation as appropriate. Preserve one cross-boundary regression or deterministic simulation when feasible. When a defect crosses deployment/schema versions or retry/replay attempts, make the regression source explicitly state or assert the concrete stable identity field/value, each relevant version or attempt boundary, and the durable or idempotent outcome. Referencing an imported incident constant or opaque helper without asserting those correlated identity/version facts is insufficient, and a single-version happy path does not cover a cross-version handoff failure.

Keep a version or attempt handoff in one executable causal regression when that handoff is part of the defect: assert the same request/message/entity identity as it moves through each relevant version or attempt, then assert the durable state and externally visible effect. Separate tests against separate stores can prove local behavior but cannot prove that the cross-boundary handoff, replay, or deduplication preserved identity. Report build, replay, and external-service checks only from retained execution evidence; otherwise label them unavailable or synthetic.

Use parent `debugging` for the overall reproduce/hypothesize/fix/regress discipline. Use `concurrency-debugging` for shared-process scheduling defects, `deterministic-debugging` for one captured payload/state path, and `performance-debugging` when the primary failure is measured latency/resource behavior rather than distributed correctness.

## Workflow

1. Pick one logical operation and carry its stable identity across every boundary: request or trace ID, message or event ID, entity and version, attempt number, acknowledgement, and durable transition.
2. State the delivery and consistency contract before inspecting logs: sent, acknowledged, processed, committed, and current are different states.
3. Reconstruct where the observed history first becomes impossible under that contract.
4. Test only faults the system can actually exhibit and the exercise is authorized to induce.
5. Fix the owning contract, then prove recovery: retry, replay, idempotency, stale-state rejection, or reconciliation.

## Worked example

A job is acknowledged by the API but never becomes visible to the worker. Correlate the same message identity through the queue and the worker store, including the attempt number and deployment version. The first impossible transition is a successful acknowledgement write with no durable record behind it, so the defect lives in the handoff, not in worker processing. The regression asserts that same identity across the version boundary and the durable outcome, not two separate local behaviors.

## Anti-patterns

| Shortcut | Why it fails | Correct move |
|---|---|---|
| Infer causality from timestamps | Skew, buffering, and retries reorder observations | Correlate stable identity and version across boundaries |
| Trust one component success log | The handoff is exactly where logs disagree | Compare evidence at every boundary |
| Invent a cause where observability ends | Missing data becomes a false story | Name the smallest missing correlation evidence |
| Prove two local paths separately | The cross-boundary handoff stays untested | Assert one identity through each version and attempt |
| Disrupt a live service to diagnose it | Explanation requests do not authorize outages | Prefer captured traces or isolated reproductions |

## Verification checklist

- [ ] One logical operation identity is correlated across all relevant boundaries
- [ ] Delivery states (sent, acknowledged, processed, committed) are distinguished
- [ ] The first impossible transition under the contract is identified
- [ ] Cross-version or cross-attempt regressions assert identity and durable outcome
- [ ] Recovery behavior was exercised, or the check is labeled unavailable or synthetic

Use [the maintained source map](references/sources.md) for trace-correlation and troubleshooting guidance.
