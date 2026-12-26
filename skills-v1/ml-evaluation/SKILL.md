---
name: ml-evaluation
description: Evaluate predictive models with leakage-safe splits, deployment-aligned metrics, baselines, calibration, and uncertainty. Use when comparing non-generative predictions under real failure costs; use llm-evaluation for generative or agent behavior and data-analysis for analysis without a model-performance decision.
---

# ML Evaluation

Start from the deployment decision and data-generating process, not from whichever metric a library exposes by default. Evaluation is invalid when the test population, split logic, preprocessing or operating threshold leaks information the deployed model would not have.

## Workflow

1. **Define the deployment contract.** Name the prediction target, prediction time, population, unit of observation, available features at prediction time, current/dummy baseline, decision the score supports, material error types and their relative costs. Separate discrimination/ranking quality from probability quality and downstream decision utility.
2. **Choose a split that respects dependence.** Split before learned preprocessing. Use stratification only when independence assumptions permit it; use grouped splits for repeated entities, temporal/backtest splits for time-dependent deployment, and other structure-aware partitions when records share sources, sessions, locations or near-duplicates. Document why the split represents future use.
3. **Keep model selection away from the final test.** Fit preprocessing, feature selection, calibration and hyperparameters on training/development data only. Use cross-validation or a validation set for selection and thresholding, then reserve an untouched test/decision set for the final estimate. Repeatedly inspecting test errors turns the test into development data.
4. **Select metrics from failure costs and prevalence.** For classification, inspect the confusion matrix and class-wise metrics rather than relying on accuracy when imbalance or asymmetric cost matters. Use precision/recall/F-beta, PR/ROC curves, ranking metrics or cost/utility as the use case requires. For probabilistic outputs, use proper scoring rules and reliability/calibration diagnostics. For regression, choose errors and quantiles that match operational loss, not a universal favorite metric.
5. **Choose operating thresholds on development data.** Translate scores/probabilities into actions using an explicit cost, capacity or quality target. Do not optimize the threshold on the final test. If the product supports abstention/manual review, evaluate coverage versus error/utility and define what happens below confidence.
6. **Evaluate calibration separately.** Reliability diagrams and proper scores can reveal probability problems that rank metrics hide. Calibrate using data not used to fit the base model and verify that calibration improves the decision-relevant property; do not infer good calibration from ROC-AUC or accuracy alone.
7. **Compare paired outcomes with uncertainty.** Evaluate candidate and baseline on the same examples/splits. Preserve per-example predictions, use a paired resampling/interval or other justified inferential method, and report both effect size and uncertainty. For cross-validation, keep comparable folds and summarize fold variability without pretending correlated folds are independent observations.
8. **Slice before celebrating an average.** Predeclare high-value segments such as rare classes, geography/device/source, entity frequency, time periods, input-quality bands or operational regimes. Investigate worst regressions and low-support slices; label exploratory slice mining separately from confirmatory gates.
9. **Test drift and robustness that deployment can plausibly encounter.** Compare temporal/cohort distributions, missingness, label delay, class prevalence and representative perturbations. Prefer natural shift/backtests over arbitrary noise. Distinguish covariate shift, label shift, target/concept change and data-pipeline breakage where evidence permits.
10. **Keep invalid runs visible.** Missing labels, corrupt records, failed preprocessing, unsupported classes and scoring exceptions need explicit accounting. Do not silently drop hard rows or map fit/scoring failures to favorable values.
11. **Persist a reproducible decision artifact.** Record dataset/split revision, preprocessing/model/calibration/threshold versions, seeds/split indices, baseline, metrics, intervals, slices, exclusions and raw predictions needed to reproduce the result. Preserve genuine failures as regression cases.

## Boundaries

- `llm-evaluation` owns generative-language and agent behavior, semantic judges, trajectories and stochastic free-form outputs. These are sibling evaluation disciplines; engineering a model is a separate responsibility that may require either discipline's evidence.
- `data-analysis` owns descriptive/diagnostic analysis when no model-quality or deployment decision is being estimated.
- `statistical-inference` owns deeper causal/hypothesis/modeling questions beyond the performance comparison needed here; compose it when inference assumptions are themselves central.
- `fine-tuning-training` and other training skills own candidate creation and hyperparameter/training procedures. Keep final evaluation data outside those optimization loops.
- `recommendation-ranking` owns recommender/search ranking architecture and product objectives; this skill can supply generic split, uncertainty and calibration discipline when evaluating a predictive component.

## Worked example

Input: decide whether a churn model replaces the current rule-based score.

```text
Good: prediction time fixed before feature selection so no post-event field leaks; split grouped by account and temporal so the same account never spans train and test; threshold chosen on validation data under a stated cost ratio; paired bootstrap interval on the same held-out accounts; calibration curve reported beside ranking metrics; worst slice (new accounts under 30 days) named with its support count.
Bad: random row split over repeated accounts, accuracy on an imbalanced target, threshold tuned on the test set, and calibration inferred from a high AUC.
```

## Verification checklist

- [ ] Deployment contract stated: target, prediction time, population, features available then, error costs, baseline
- [ ] Split respects dependence (grouped, temporal, or near-duplicate aware) and precedes any learned preprocessing
- [ ] Final test untouched by selection, calibration, and thresholding; selection data kept separate
- [ ] Metrics chosen from failure costs and prevalence; confusion matrix or class-wise results inspected where relevant
- [ ] Calibration evaluated separately from discrimination, on data not used to fit the base model
- [ ] Candidate and baseline compared on identical examples with paired uncertainty and effect size
- [ ] Predeclared slices and worst regressions reported; exploratory slice mining labelled exploratory
- [ ] Drift and robustness checked against plausible deployment shift, not arbitrary noise
- [ ] Exclusions, corrupt rows, and scoring failures accounted for, never silently dropped
- [ ] Reproducible artifact persisted: data revision, split indices, seeds, versions, raw predictions

## Anti-patterns and rationalizations

| Excuse | Reality |
|---|---|
| "Accuracy is 94 percent, so the model is good." | With imbalance or asymmetric costs, accuracy hides the failures that matter. Inspect the confusion matrix. |
| "AUC is high, so probabilities are calibrated." | Ranking quality says nothing about probability quality. Check reliability directly. |
| "We tuned the threshold on the test set to be safe." | That turns the test into development data. Choose thresholds on validation data only. |
| "Rows were dropped because they errored." | Silently dropped hard rows inflate the estimate. Account for every exclusion. |
| "The average improved, so every segment did." | Predeclare slices and report worst regressions before celebrating an average. |

Use [the maintained source map](references/sources.md) for metric and implementation details. Treat library defaults as tools, not as evidence that a split or metric is appropriate for the deployment problem.
