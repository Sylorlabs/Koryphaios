---
name: performance-testing
description: Design reproducible benchmarks with representative workloads, latency distributions, throughput, resource use, and variance. Use when building or running performance tests; use performance-verification for release-budget verdicts and performance-debugging to diagnose regressions.
---

# Performance Testing

Build measurements that another engineer can rerun and interpret. A benchmark is a protocol: workload, environment, dataset, pacing model, warmup, measurement window, correctness oracle, resources, repetition policy, and raw artifacts. A single timing number is not a benchmark.

## Benchmark protocol

1. **Name the user/system consequence.** Decide what is being measured and why: request latency/throughput, startup, frame time, memory, CPU/GPU utilization, energy, queue delay, or a component operation. State whether the claim is cold, warm, burst, sustained, or limit behavior.
2. **Freeze identity.** Record build/commit and optimization mode, hardware/VM/container shape, OS/kernel/runtime, dependency versions, power/performance mode, dataset/cardinality, topology, cache state, and benchmark-tool version. Do not compare results from materially different environments as if they were one baseline.
3. **Choose a workload model that preserves demand.** For service arrival-rate claims, prefer an open workload model when slowing responses must not reduce offered request rate; record scheduled/started/completed and dropped iterations. For closed/concurrency workloads, state that the achieved arrival rate depends on response time.
4. **Separate warmup from measurement.** Warm caches/JITs/pools only when the target claim is warm steady state, and discard warmup samples. Measure cold behavior separately when it matters. Avoid arbitrary sleeps that change an arrival-rate model.
5. **Measure distributions and correctness.** Preserve p50/p95/p99 or the exact relevant distribution, achieved throughput, error rate, and resource/saturation signals. Validate representative responses/state under load; faster wrong responses are failures, not improvements.
6. **Repeat and report variance.** Run independent repetitions when noise or regression size warrants it. Preserve per-run results, median/mean as appropriate, spread/standard deviation or confidence summary, and notable environmental drift. Interleave baseline/candidate runs when long-term machine state can bias a sequential comparison.
7. **Keep raw artifacts.** Save workload configuration, exact command/tool version, machine identity, per-run raw output, and correctness/error evidence. A summarized chart without raw counts and workload identity is insufficient for regression evidence.

## Measurement pitfalls

- Avoid averages alone for skewed latency; tail percentiles can expose user-visible saturation hidden by a mean.
- Watch coordinated omission: if the load generator waits for a slow response before scheduling the next request, it can under-sample the periods users would have experienced under fixed arrival demand.
- Track load-generator saturation too. Dropped iterations, exhausted virtual users, client CPU/network limits, or telemetry backpressure can make the benchmark measure the harness instead of the system under test.
- Microbenchmarks prove a small operation under an artificial harness; label them as such and do not generalize to end-to-end product latency without supporting evidence.

## Boundaries

- `performance-verification` consumes a defined benchmark and explicit budget/baseline rule to issue a pass/fail verdict. This skill designs/runs the measurement protocol and produces the reusable evidence.
- `performance-debugging` explains why a measured regression exists using profiles/traces/counters; do not guess a cause from benchmark output alone.
- `database-performance` owns query plans, indexes, lock/I/O diagnosis, and database-specific tuning after a benchmark localizes the bottleneck there.
- `testing-engineering` owns the broader suite/CI strategy and when benchmarks should run.

## Worked example

A service team benchmarks checkout latency under an open workload model at a fixed arrival rate, so a slow response does not reduce offered load (coordinated omission avoided). Identity is frozen: build, instance shape, dataset cardinality, cache state, and harness version are recorded, warm-up samples are discarded, and three independent repetitions report p50/p95/p99, achieved throughput, error rate, and per-run spread. Raw outputs and the exact command are retained, so a later engineer can rerun the identical protocol; a single timing number from a laptop run is never quoted as the service baseline.

## Verification checklist

- [ ] The measured consequence and claim type (cold, warm, burst, sustained, limit) are stated before running
- [ ] Build, environment, dataset, cache state, and tool version identity are frozen and recorded
- [ ] Workload model is chosen deliberately (open for arrival-rate claims, closed stated as such) with dropped iterations tracked
- [ ] Warm-up is separated from measured samples; cold behavior is measured separately when claimed
- [ ] Distributions, throughput, error rate, and saturation signals are preserved, with correctness validated under load
- [ ] Repetitions report variance and per-run results; raw artifacts and the exact command are retained

## Anti-patterns and rationalizations

| Temptation | Reality |
|---|---|
| "One run, one number, done" | A single timing is not a benchmark; variance and identity decide whether it means anything |
| "Closed loop is fine, it is simpler" | A closed generator under-samples exactly the slow periods fixed-arrival users would experience |
| "Report the mean latency" | Skewed latency needs percentiles; the mean hides user-visible saturation |
| "The harness kept up, assume it" | Check dropped iterations and client saturation, or the benchmark measured the harness |
| "Microbenchmark result applies to the product" | Microbenchmarks prove a small operation under an artificial harness; label them as such |
| "Faster under load, ship it" | Validate responses under load; faster wrong output is a failure, not an improvement |

Use [the maintained source map](references/sources.md) for open/closed load semantics, current k6 threshold/metric behavior, benchmark warmup/repetition controls, and SRE latency/saturation guidance.
