---
name: market-strategy
description: Develop market and competitive strategy from customer jobs, segments, alternatives, economics, capabilities, differentiation, and uncertainty. Use when the request specifically requires market strategy, competitive strategy, market entry, positioning strategy.
---

# Market Strategy

## Responsibility

Define the decision, target customer/job, alternatives including non-consumption, buying process, willingness to switch, distribution, economics, regulatory constraints, and company capabilities. Separate observed market facts from assumptions and choose where not to compete as explicitly as where to compete.

Verification focus: Triangulate primary customer evidence, authoritative market data, competitor behavior, pricing/distribution evidence, and small tests of the riskiest assumptions before large commitments.

Failure boundaries: Do not equate TAM with obtainable revenue, rely on competitor feature grids as strategy, fabricate market-share precision, or assume expressed interest equals purchasing behavior.

## Hierarchy and routing

- Broader skills: market-competitive-research.
- No narrower bundled child is declared.

## Choose where to compete

Build alternatives around a segment's problem, current workaround, and buying constraint. Include doing nothing when the pain does not justify switching. Compare obtainable demand, access to customers, willingness to pay, delivery capability, response by competitors, and the resources each option consumes. A large category is not attractive when distribution or procurement prevents access.

Make differentiation falsifiable: identify which customer values which difference, why existing alternatives cannot supply it equally well, and what evidence would refute that belief. Separate today's capability from the roadmap. Preserve contrary interviews, unsuccessful trials, and lost deals rather than selecting only supportive evidence.

Use secondary data for broad context and direct customer work for the unresolved decision. Label sampling limits and the period each estimate covers. Express market estimates as transparent assumptions or ranges instead of borrowing precise market share from an unrelated population.

Recommend a coherent set of choices and exclusions, with a bounded next test and criteria for changing course. Pricing, channel execution, and investment approval belong to their respective skills when those outputs are requested. A strategy document is not authorization to enter contracts or spend capital.

Reconcile the final recommendation and verification summary against the evidence artifacts that actually exist. Claim a check, evidence map, or validation step as completed only when its recorded result is available; if an artifact was not produced, a check did not finish, or the supporting evidence is missing, label that item unavailable or unverified instead of describing it as completed.

When the task requires multiple output artifacts, create the smallest decision and verification set before expanding optional research or prose. Use a supported editing method, preserve fixed inputs, and reopen the required outputs. A stated local validation command is not observed evidence unless the command result and the validated artifact are captured. Do not claim that an evidence map, checker, market test, customer purchase, or regulatory review exists when the workspace does not contain the corresponding output or execution record.

## Worked example

Input: a small vendor considers entering a category dominated by two incumbents.

```text
Good: decision stated as one named customer job with a painful current workaround; alternatives include doing nothing; obtainable demand is separated from total category size by distribution access and switching cost; differentiation is falsifiable ("ops leads at 200 seat firms value offline audit export; incumbents cannot ship it this year because their storage design forbids it; refuted if a lost-deal interview cites another reason"); a bounded test and a course-change criterion close the recommendation.
Bad: total category size presented as obtainable revenue, a feature grid labelled strategy, and supportive interviews only.
```

## Verification checklist

- [ ] Decision, target customer/job, and where-not-to-compete choices stated explicitly
- [ ] Alternatives include substitutes and non-consumption, with switching costs and willingness to switch assessed
- [ ] Market facts separated from assumptions; sampling limits and estimate periods labelled
- [ ] Market size expressed as transparent ranges or assumptions, never borrowed precise share
- [ ] Differentiation stated falsifiably: who values it, why rivals cannot match it equally, what would refute it
- [ ] Pricing, distribution, capability, and competitor response considered per option
- [ ] Contrary evidence (failed trials, lost deals, dissenting interviews) preserved alongside supportive evidence
- [ ] Recommendation ends with a bounded next test, stop or pivot criteria, and any unverified claim marked unavailable
- [ ] Verification discipline is marked unavailable whenever checks were only designed and not executed; a design alone is never marked passed
- [ ] The alternatives table includes explicit exclusions alongside stop, pivot, and proceed gates

## Anti-patterns and rationalizations

| Excuse | Reality |
|---|---|
| "The category is huge, so entry is attractive." | Obtainable demand depends on distribution, procurement access, and switching cost, not category size. |
| "We win on features." | A feature list is not strategy. Name the customer value rivals cannot supply equally well. |
| "Interviews were enthusiastic, so demand is proven." | Expressed interest is not purchasing behaviour. Test the riskiest assumption cheaply first. |
| "Roadmap features count as capability." | Separate today's capability from the roadmap in every comparison. |
| "The strategy document is done, so spend is approved." | Strategy is not authorization to contract or spend; approvals belong to their owning process. |

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
