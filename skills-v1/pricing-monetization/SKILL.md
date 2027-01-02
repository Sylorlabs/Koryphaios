---
name: pricing-monetization
description: Design pricing and monetization around customer value, segmentation, packaging, usage, willingness to pay, economics, and operational constraints. Use when the request specifically requires pricing strategy, monetization, pricing tiers, usage based pricing.
---

# Pricing Monetization

## Responsibility

Identify value metric, customer segments, alternatives, willingness/ability to pay, cost-to-serve, packaging, discounting, billing complexity, expansion paths, and fairness/trust implications. Model how pricing changes behavior and sales motion rather than optimizing a spreadsheet in isolation.

Verification focus: Use customer research, historical conversion/retention, conjoint or pricing studies when justified, controlled packaging tests where feasible, and scenario economics across adoption/usage distributions.

Failure boundaries: Do not price solely from competitor averages or cost-plus, hide unavoidable fees, create tiers no segment understands, or extrapolate willingness-to-pay from tiny convenience samples.

## Hierarchy and routing

- Broader skills: market-competitive-research.
- No narrower bundled child is declared.

## Design the commercial contract

Choose a charging unit that customers understand and that tracks delivered value without making ordinary use unpredictable. Compare a fixed fee, seats, quantity tiers, and metered use only when they fit the buying motion. Distinguish volume pricing from graduated tiers; a boundary can change the bill differently under each model.

Calculate representative bills for small, typical, and heavy use, including minimums, discounts, overages, renewal terms, and support costs. Show contribution and cash timing separately. Include customers whose behavior becomes uneconomic under the proposal rather than evaluating only the average account.

Treat an interview answer as evidence of stated preference, not a completed purchase. Compare it with observed conversion, retention, and the available alternatives. State the sample and uncertainty of any willingness to pay study. Changes to live prices require appropriate authority and a plan for existing contracts, communication, migration, and dispute handling.

Deliver a value and segment rationale, transparent packaging, boundary bill examples, and a test that could reject the proposal. Payment tooling proves whether billing can implement a model; it does not prove demand. Business case analysis owns the broader funding recommendation.

## Execute and verify the decision

Build the required deliverable set early and refine it with the available evidence. Preserve fixed inputs, including the task README and evidence packet. Follow caller-defined fields, artifact paths, and output constraints, using a supported editing method and validating final outputs against the input and requested contract. Reopen the required outputs before claiming completion.

When the caller requires a structured evidence map, account for each named artifact using the caller's status vocabulary and ownership contract. Distinguish candidate-produced and evaluator-owned evidence from unavailable evidence, explaining material gaps. Keep the final decision, performed verification, and unavailable checks separate; local review of one's own work is not independent proof of a business outcome. For example, if the caller's evidence-map schema explicitly defines `produced`, `external-evaluator`, and `unavailable`, use those values exactly as documented and do not replace the contract with a different vocabulary.

For **usage tier redesign**:

1. Establish the current contract per cohort, including grandfathered customers and discounts; segment by buyer, seats, usage distribution, revenue, expansion/churn, variable infrastructure cost, support and payment cost. Document missing customer records without filling gaps with invented averages.
2. Model each candidate against the status quo at the _individual customer_ level. Compute bill changes at every boundary and for extreme usage, aggregate revenue and contribution by segment, and quantify adverse tail outcomes. For graduated tiers, price units within each band; for volume tiers, apply the applicable rate to all units. Include refunds, credits, taxes where relevant and billing reconciliation work.
3. Make the recommendation conditional on a measured willingness-to-pay and retention/conversion test, economics guardrails, legal contract constraints and who can approve or roll back a change. A high average margin cannot justify punitive outliers or retroactive contract changes.

For **trial length or paywall changes**:

1. Separate activation time from conversion time by segment, especially enterprise users waiting on security review. Respect existing trial promises and entitlement snapshots through renewals or migrations.
2. If the proposed experiment changes both trial duration and feature gate, use separate arms or a factorial design where feasible. Define eligibility, randomization, exposure, assumptions about sample size and power, observation windows, missingness/contamination handling and owner for billing/entitlements. Never ascribe an observed conversion lift to one component of a bundled experiment.
3. Track paid conversion alongside activation, qualified enterprise opportunities, retention, complaints, refunds, usage, contribution and support load. Specify a stop rule, a negative-path probe (billing/entitlement mismatch, cancellation or segment regression), and a concrete rollback that honors existing users' terms. Label outcomes **not measured** until the actual test runs.

In every artifact, attach each assertion to a source, dated measurement, contract or a clearly marked assumption. Show the calculation or test needed to overturn the decision. If only a synthetic packet exists, report a reproducible **design and verification plan**, with unperformed customer tests and live billing checks explicitly unavailable; never call a planned test a completed experiment.

## Worked example

A usage tier redesign computes, for every existing customer, the bill under the status quo and under each candidate at the individual level. Boundary customers just above a volume threshold are listed by name segment, because a volume tier can reprice all units when crossing it while a graduated tier cannot. Grandfathered contracts and discounts are preserved per cohort, heavy users whose cost-to-serve exceeds the new price are surfaced rather than averaged away, and the recommendation is conditional on a willingness-to-pay and retention test with a stated stop rule. Unperformed customer tests are labeled unavailable, never reported as a completed experiment.

## Verification checklist

- [ ] Value metric, segments, alternatives, cost-to-serve, and fairness implications are identified before any numbers
- [ ] Representative bills are computed for small, typical, and heavy use, including minimums, discounts, overages, and renewal terms
- [ ] Volume versus graduated behavior is distinguished at every tier boundary, and adverse tail customers are modeled explicitly
- [ ] Willingness to pay rests on observed behavior or a stated sample with uncertainty, not on interview enthusiasm alone
- [ ] Experiments that change two variables use separate arms or a factorial design, with a stop rule and a rollback that honors existing terms
- [ ] Every artifact named by the task is accounted for in the evidence map before completion is claimed

## Common mistakes and rationalizations

| Temptation                                                      | Reality                                                                                                  |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| "Price at the competitor average plus margin"                   | Competitor averages and cost-plus ignore value, segment, and behavior; model the customer's alternatives |
| "The average account works, so the model works"                 | Customers made uneconomic by the proposal are part of the decision, not rounding errors                  |
| "Users said they would pay, demand is proven"                   | An interview answer is stated preference; compare it with conversion, retention, and alternatives        |
| "Change trial length and the paywall together, faster learning" | Bundled changes cannot attribute lift to either component; use separate arms or a factorial design       |
| "Hide the unavoidable fee; mention it at checkout"              | Hidden fees break trust and fairness; price the full bill transparently                                  |
| "The local self review confirms the economics"                  | A self review is not independent proof of a business outcome; label unexecuted checks unavailable        |

Use [the maintained source map](references/sources.md) for facts that depend on versions and for source conflicts.
