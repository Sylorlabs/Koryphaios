---
name: operational-data-analysis
description: Turn production or process data into decisions while accounting for instrumentation and system change. Use when the request specifically requires operational analysis, production metrics, incident data, process monitoring; prefer a narrower child only when its boundary is established.
---

# Operational Data Analysis

## Responsibility

Start from the operational decision and identify the selected specialty explicitly as **operational-data-analysis**. Validate metric definitions, event generation, clocks, sampling, aggregation, retries, identity, late data, schema changes, and observability gaps. Compare meaningful baselines and segments and tie findings to thresholds and verification. Do not substitute a vague label such as target guidance for the scope boundary.

## Hierarchy and routing

- Broader skills: data-analysis.
- Narrower children: finops-cloud-cost.

## Goal

Turn production or process evidence into a bounded operational decision. Begin with the decision owner, action, urgency, acceptable risk, baseline, and measure of success. Trace each metric from the event or measurement source through identity, clock, sampling, retry, aggregation, retention, schema evolution, dashboard, and alert. A familiar name such as "availability" or "active user" does not establish comparable meaning.

## Method

Validate event coverage and timing against independent signals where possible. Separate demand changes, configuration changes, deployments, incidents, and instrumentation changes from behavior changes. Compare like exposure, meaningful segments, and stable baselines; inspect both tail behavior and aggregates. Make late, duplicate, missing, and backfilled records visible. Turn a finding into an action only when its threshold, owner, expected effect, and verification plan are clear. If the metric is too weak for the decision, recommend instrumentation or a smaller claim instead of a confident chart.

Treat instance count as confounded with work mix rather than a standalone saturation predictor. State why capacity comparisons such as `c * mu` depend on work mix, define a predeclared reproducible knee criterion such as a slope ratio between intervals, and carry source-limited extrapolations into the method.

Preserve aggregation semantics. An average of instance-level percentiles is not a fleet percentile. Compute the required quantile from raw observations or a compatible merged distribution, keeping windows, bucket resolution, and population aligned. When only precomputed percentiles survive, report that limitation rather than fabricating a global tail estimate.

## Evidence and failure modes

Return metric lineage, data-quality caveats, baseline rationale, segment results, operational recommendation, and follow-up verification. Ground verification notes in observable artifact checks such as packet inspection, traceability, and negative paths, and state plainly when no runnable test suite exists. Do not claim a validation command ran unless the packet retains its output or receipt; otherwise label it unverified or rerun with captured output. Do not assume a particular telemetry stack, database, or dashboard. Frequent failures are alerting on ratios with changing denominators, comparing releases with unequal traffic, averaging away severe tails, treating retries as demand, using deploy time as exposure time, and reporting an incident correlation as root cause without a supporting trace.

## Completion evidence

- Metric lineage, query or extraction method, population, windows, and aggregation definition
- Comparable baseline and segment results with missing-data and instrumentation caveats
- Decision-linked findings, uncertainty, and an observable check for the proposed action
- Exact operational-data-analysis scope label, with broader, child, and neighboring responsibilities kept distinct

`observability-sre` owns production instrumentation and alert-system design; this skill analyzes the resulting evidence. `finops-cloud-cost` owns cloud billing and allocation semantics when that narrower boundary is material.

## Worked example

An availability drop is traced from the metric back to its event source. Lineage shows the denominator changed the same week a deploy removed a retry path, so retries (previously counted as separate attempts) vanished from both numerator and denominator. The comparison is redone on a stable population with the instrumentation change flagged, the tail percentile is recomputed from raw observations instead of averaging per-instance percentiles, and the recommendation becomes "fix the event definition, then re-baseline", not "users recovered".

## Verification checklist

- [ ] Metric lineage is traced from dashboard to event source, including clock, sampling, retry, and schema changes
- [ ] Demand, deployment, incident, and instrumentation changes are separated from behavior changes
- [ ] Baselines and segments use like exposure and stable windows; tails are inspected, not averaged away
- [ ] Quantiles are computed from raw observations or a compatible merged distribution, never by averaging percentiles
- [ ] Late, duplicate, missing, and backfilled records are made visible with their handling stated
- [ ] Each finding carries a threshold, owner, expected effect, and an observable follow-up check

## Common mistakes and rationalizations

| Temptation                                           | Reality                                                                                               |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| "Average the per-instance p95s for the fleet number" | An average of percentiles is not a fleet percentile; recompute from raw data or report the limitation |
| "Retries look like demand growth"                    | Trace the metric to its events; retries and backfills inflate counts without any behavior change      |
| "The ratio moved, so behavior changed"               | Check whether the denominator, population, or instrumentation changed first                           |
| "Deploy time is when users were exposed"             | Exposure starts when traffic reaches the change, not at deploy time                                   |
| "This incident correlates, so it caused the drop"    | Correlation needs a supporting trace before it becomes root cause                                     |
| "Severe tails are outliers, safe to drop"            | The tail is often the user-visible failure; report it alongside the aggregate                         |

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
