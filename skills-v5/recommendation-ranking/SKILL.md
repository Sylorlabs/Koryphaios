---
name: recommendation-ranking
description: Engineer recommenders with explicit objectives, feedback bias, candidates, ranking, and serving evidence. Use when personalized recommendations, feed ranking, or recommendation policy changes; use embedding-systems for representations and vector-search-systems for index mechanics.
---

# Recommendation and Ranking

A recommender learns from what the previous policy exposed, not from an unbiased sample of user preference. Treat candidate eligibility, exposure, feedback semantics, ranking objective, exploration, serving state and evaluation as one contract.

An event validator or inverse-propensity aggregate is only one input to that contract. Before accepting a recommendation change, record the product utility and guardrails, candidate eligibility and retrieval coverage, ranking/slate construction, exposure and label semantics, temporal feature boundary, offline retrieval/ranking/slice evidence, and serving/launch/rollback state. If those stages are absent, report a partial data-quality or evaluation result rather than calling it a recommender implementation or launch decision.

## Workflow

1. **Define the product decision and utility.** State what is being ranked, for whom, at what moment, and which user/product outcome matters. Separate immediate engagement from long-term value, satisfaction, retention, revenue, safety, marketplace health or other guardrails. Do not optimize click-through simply because it is easy to log.
2. **Separate retrieval, ranking and policy stages.** Document candidate sources, eligibility filters, retrieval limits, scoring/ranking stages, reranking/business constraints and final slate construction. A ranking model cannot recover relevant items that candidate generation never supplies.
3. **Model exposure before feedback.** Distinguish impressions/exposure from clicks, dwell, saves, purchases, hides, reports and other events. An item not clicked is not automatically a negative if it was never shown or was effectively invisible because of position. Preserve request/session/user/item IDs and displayed position.
4. **Use point-in-time-correct features.** Build examples from feature values available at the ranking decision time. Prevent future catalog state, post-impression aggregates, label-derived statistics or delayed outcomes from leaking backward. Version feature definitions and joins.
5. **Split on deployment time and dependency.** Prefer temporal/backtest splits when the production task predicts future behavior. Keep repeated sessions, near-duplicate events and derived labels from contaminating validation/final sets. Include seasonality or catalog-change windows when material.
6. **Evaluate candidate generation separately.** Measure whether relevant/eligible items enter the candidate set with Recall@K, hit rate, coverage or task-appropriate retrieval metrics. Slice by new users/items, long tail, locale/market and sparse-history cases. Keep ANN implementation details in `vector-search-systems` when the representation is fixed.
7. **Evaluate ordering at the decision depth.** Use NDCG, MRR, MAP, precision/recall or other ranking metrics whose gain/position semantics match the product. Report metrics at the actual slate depth and important segments. Do not claim online impact from a small offline delta in ranking metrics alone.
8. **Track slate and ecosystem quality.** Measure diversity, novelty, catalog/provider coverage, duplication, freshness and constraint satisfaction when relevant. Popularity-biased accuracy can improve while cold-start users, long-tail items or marketplace suppliers become worse off.
9. **Treat logged-policy data as biased.** Position, selection and exposure bias make observational comparisons non-causal. If propensities are reliably logged and the estimator assumptions hold, use appropriate counterfactual estimators with diagnostics; otherwise describe the result as offline/observational and require a controlled online experiment for causal launch claims.
10. **Make exploration explicit.** Define exploration eligibility, risk budget, probability/propensity logging, exclusions and user/product guardrails. Never mix exploratory traffic into training or evaluation without preserving the action probability and policy version needed to interpret it.
11. **Validate online changes causally.** When authorized, specify randomization unit, assignment persistence, primary metric, guardrails, ramp criteria, minimum exposure/duration logic and rollback. Watch for interference, carryover, novelty effects and delayed outcomes where they invalidate a naive A/B read.
12. **Preserve train-serving parity.** Verify online candidate filters, feature freshness/defaults, entity IDs, normalization and model/reranker versions against offline construction. Test cold-start and missing-feature fallbacks, inventory/eligibility changes and stale-cache behavior.
13. **Audit feedback loops and abuse.** Check whether ranking amplifies popularity, spam, strategic supplier behavior, bots, clickbait or position artifacts. Prefer debiased or exploration-informed evidence over recursively treating prior exposure as ground truth preference.
14. **Promote with reversible evidence.** Persist dataset/log windows, policy/model/features, candidate-set definitions, offline metrics, online assignment/analysis and serving traces. Keep failed slices and experiment regressions, and preserve a fast fallback or prior policy for rollback.

Reject incomplete policy records explicitly: an omitted exposure cutoff, missing action propensity for exploration traffic, malformed event object, or missing candidate-policy version must be a negative path or an identified limitation, not an accepted ordinary negative or positive label. Exercise recovery by rerunning the same temporal/policy window after the defect is corrected and record the changed evidence.

## Boundaries

- `embedding-systems` owns embedding model/task/dimension/normalization identity. This skill owns how user/item signals and embeddings become recommendation candidates, scores and product policy.
- `vector-search-systems` owns ANN/vector-index algorithms, capacity, filtering execution and low-level search latency. This skill owns candidate relevance/coverage and downstream ranking objectives.
- `ml-evaluation` owns general statistical evaluation methodology. This skill owns recommender-specific exposure bias, ranking/retrieval metrics, feedback loops, cold-start/long-tail and online-policy semantics.
- `fine-tuning-training` owns changing model/adapter weights. This skill defines recommender labels, objectives, temporal data and release evidence that training must satisfy.
- Generic database sorting, search-index tuning, static editorial ordering or UI list layout do not activate this skill unless a recommendation/ranking policy is being changed or evaluated.

## Worked example

A feed ranker change lifts offline NDCG by 0.4 points. Before any launch claim, the evidence record must answer:

- Product utility: which outcome is optimized (for example 7-day retention), and which guardrails (seller concentration, complaint rate) stop the launch.
- Exposure semantics: an item shown at position 9 and not clicked is recorded as exposed-not-clicked with its position, not as a plain negative. An item never shown is not a negative at all.
- Temporal boundary: features use only values available at decision time. A post-impression aggregate in the training table is leakage and invalidates the offline metric.
- Retrieval coverage reported separately (Recall@K on relevant items), sliced by new users and long-tail items, before ordering metrics are quoted at slate depth.

If propensities were not logged, the offline delta is observational. The launch decision waits for a controlled online experiment with a named randomization unit and rollback policy.

## Anti-patterns

| Excuse | Reality |
|---|---|
| "Not clicked means the user disliked it" | Items never shown, or effectively invisible by position, are not negatives. Model exposure before feedback. |
| "Offline NDCG rose, so launch it" | Small offline deltas do not establish online impact. Require causal online evidence for launch claims. |
| "Optimize click-through, it is easy to log" | Easy logging is not product utility. Separate immediate engagement from long-term value and guardrails. |
| "Future catalog state in features is a minor leak" | Post-impression aggregates leaking backward invalidate the evaluation. Build point-in-time-correct features. |
| "Exploration traffic is just more training data" | Exploration needs logged action probabilities and policy versions, or it cannot be interpreted later. |
| "Accuracy improved while niche sellers vanished" | Track slate and ecosystem quality: diversity, coverage, cold-start slices, and marketplace health. |

## Verification checklist

- [ ] Product decision, utility, and guardrails stated before any metric is quoted
- [ ] Retrieval, ranking, reranking, and slate construction documented as separate stages
- [ ] Exposure, position, and event semantics preserved; unseen items never labeled negative
- [ ] Features point-in-time correct, with versioned definitions and joins
- [ ] Temporal or deployment-time split used, contamination between sets checked
- [ ] Retrieval metrics (Recall@K) reported separately from ordering metrics at actual slate depth
- [ ] Slices cover new users, new items, long tail, and sparse history
- [ ] Exploration eligibility, risk budget, and propensity logging defined
- [ ] Online experiment design named (unit, primary metric, guardrails, ramp, rollback) before causal claims
- [ ] Train-serving parity verified, including missing-feature and cold-start fallbacks

Use [the maintained source map](references/sources.md) before encoding framework-specific retrieval, ranking, sampling or evaluation behavior.
