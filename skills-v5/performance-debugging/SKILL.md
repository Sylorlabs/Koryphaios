---
name: performance-debugging
description: Debug latency, throughput, memory, allocation, energy, frame, or resource regressions with controlled measurement and profiling. Use when observed performance changed or violates a budget and the bottleneck or retained resource is not yet established.
---

# Performance Debugging

Reproduce the symptom under a controlled representative workload before optimizing. Record the target metric, percentile or distribution, workload shape, dataset/state, warm-up, build/runtime/configuration, hardware/resource envelope, and a comparable baseline. A benchmark that changes several of these at once cannot establish a regression.

Profile or account for the dominant resource before changing code. Separate startup from steady state and distinguish CPU, allocation/GC, memory retention, lock/contention, I/O, network/dependency time, queueing, saturation, caching, and cleanup. For latency, examine distributions and tails rather than relying only on averages. For leaks, distinguish high-water allocation from retained/live growth after completed work.

Form a falsifiable bottleneck hypothesis from the profile, make the narrow correction, then compare equivalent before/after runs with enough repetitions to expose variance. Preserve correctness checks; a faster result that changes semantics is not a performance fix.

Keep measurement provenance attached to every claimed number: workload/configuration identity, warm-up and repetition count, metric definition, runtime/resource envelope, and the retained benchmark or profile receipt. Distinguish evaluator- or harness-owned measurements from observations run by the current task. Do not fill an unavailable profile, allocation probe, or post-fix retest with plausible numbers, and do not claim a percentile when the retained sample set is empty. A source diff plus a later independent benchmark can support the implementation, but it does not turn unexecuted candidate measurements into observed results.

When the system is near capacity, relate latency/throughput changes to traffic and saturation rather than attributing the symptom to a hot function in isolation. When performance depends on an external database/service, use the relevant domain skill for its internal evidence while this skill owns the end-to-end measurement and causal comparison.

Use parent `debugging` for overall root-cause/fix/regression discipline and `performance-testing` for designing reusable benchmark/load infrastructure when there is no current regression to diagnose. Route races/deadlocks to `concurrency-debugging` and correctness failures spanning services to `distributed-debugging`.

## Worked example

A search endpoint regresses from p95 180 ms to 420 ms. The workload, dataset, warm-up, build, and hardware are frozen against the recorded baseline, and the regression reproduces. Profiling shows the added time is lock contention on a shared cache, not CPU: the profile attributes under 10% to the hot function everyone suspected. The cache lock is narrowed, and equivalent before/after runs (same workload and envelope, repeated enough to expose variance) show p95 back to 190 ms with correctness checks unchanged. The retained record lists the percentile, repetition count, and envelope beside every claimed number; no number from the unexecuted candidate profile is reported as observed.

## Verification checklist

- [ ] Symptom reproduced under a controlled workload with metric, percentile, warm-up, build, and envelope recorded
- [ ] Baseline is comparable: one variable changed at a time between baseline and candidate runs
- [ ] Dominant resource (CPU, allocation, retention, lock, I/O, queueing, saturation) is established by profile before code changes
- [ ] Hypothesis is falsifiable and tied to the profile, not to the loudest function name
- [ ] Before/after runs use equivalent conditions with enough repetitions to expose variance
- [ ] Correctness checks pass on the faster result; every claimed number carries its provenance

## Anti-patterns and rationalizations

| Temptation | Reality |
|---|---|
| "This function is hot in the profile, optimize it" | A profile shows where time goes, not what the budget needs; check the dominant resource and the percentile first |
| "One fast run proves the fix" | Variance between runs can exceed the claimed gain; repeat under equivalent conditions |
| "The average improved, so users are faster" | Averages hide tails; latency claims belong to distributions |
| "Memory is high, so there is a leak" | High-water allocation is not retained/live growth; account for what survives completed work |
| "It cannot be saturation, the function is slow" | Near capacity, latency follows traffic and queues; relate the change to saturation before blaming code |
| "Fill the missing profile with a plausible number" | Unmeasured numbers are not evidence; an empty sample set has no percentile |

Use [the maintained source map](references/sources.md) for performance signals and troubleshooting evidence.
