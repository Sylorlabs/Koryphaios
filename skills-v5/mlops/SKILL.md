---
name: mlops
description: Engineer reproducible ML pipelines, model lineage, promotion, serving parity, monitoring, and rollback. Use when changing model registries, deployment automation, feature serving, or drift-driven operations; use fine-tuning-training for weight updates and cicd-engineering for generic software delivery.
---

# MLOps

Treat production ML as a lineage graph, not a model file. A deployable revision must be traceable to code, data, feature definitions, environment, training run, model artifact/signature, evaluation, approval, serving configuration and rollback state.

Use a fail-closed promotion record with separate, immutable identities for every node in that graph: dataset manifest, feature/view revision, source revision, training run, artifact digest and signature, evaluation report and slices, approval, registry version, deployment/endpoint revision, serving configuration, and rollback target. A mutable alias, a caller-supplied boolean such as `featureParity: true`, or a single rollback string is evidence of a state claim, not proof of the underlying artifact, comparison, or approval. Missing identity or evidence blocks promotion.

## Workflow

1. **Define lifecycle identities.** Distinguish source revision, dataset snapshot, feature-definition/view revision, training run, model artifact/digest, registry version/alias, evaluation report, endpoint/deployment revision and runtime configuration. Do not collapse "model version" and "what production serves" into one mutable name.
2. **Make inputs reproducible.** Record immutable or content-addressed data manifests, schemas, feature logic, training/eval partitions, dependency/runtime images and seeds/configuration. A notebook path or registry entry without reconstructable inputs is not reproducibility evidence.
3. **Enforce point-in-time feature correctness.** Offline training features must reflect information available at each event timestamp. Online serving must use equivalent entity keys, transforms, definitions, null/default semantics and freshness policies. Test historical/offline joins separately from latest-value online serving.
4. **Package an explicit inference contract.** Record input/output schemas, preprocessing/postprocessing, model dependencies, tokenizer/encoder/category maps when applicable, hardware/runtime requirements and model signature. Validate loading in a clean runtime, not only in the training environment.
5. **Separate build from promotion.** Produce immutable candidate artifacts first. Run deterministic validation/evaluation, security/governance checks where required, then promote an alias/deployment reference to an already-qualified artifact. Avoid rebuilding or mutating weights during promotion.
6. **Gate on evaluation evidence.** A registry status is metadata, not proof of quality. Tie promotion to the exact evaluation report and slices that were run on the exact artifact/configuration. Keep final decision data outside training and automated hyperparameter/checkpoint selection.
7. **Verify train-serving parity.** Compare representative offline and online features, schemas, preprocessing and model outputs. Exercise missing entities, nulls/defaults, stale data, categorical/schema changes and dependency/version skew before canary traffic.
8. **Deploy reversibly.** Use shadow, canary or staged traffic when appropriate. Pin endpoint configuration, model artifact, feature view/store revision and resource settings. Define health/quality gates and a rollback that restores a known-good deployment without retraining.
9. **Make triggers idempotent and promotion independent of the candidate.** Three obligations are checked separately and each one fails on its own: a repeated trigger must not fork a second pipeline run (key the run on the trigger's stable identity, return the existing run, and resume a failed pipeline from its failed stage rather than restarting the graph); a rollback must be driven by production monitoring of the deployed artifact rather than by the candidate's own evaluation metrics, because a candidate that reports its own health can always promote itself; and promotion must require the complete healthy evidence set for that exact artifact, staying closed and naming the missing node when part of the lineage is absent, stale or unverified.
10. **Monitor service and model behavior separately.** Track request/error/latency/resource health plus schema violations, feature freshness, missingness, distribution shifts, prediction distribution and delayed outcome quality. A service can be healthy while model quality degrades, and vice versa.
    Return one decision record per evaluation instead of scattering the answer across calls: the canonical run identifier after duplicate triggers are collapsed, the stage the pipeline resumes at, whether promotion is allowed, and whether rollback is required. Set the canonical run identifier strictly to the authoritative `runId` (never fall back to a duplicate trigger entry when `runId` is empty or non-string, because falling back weakens immutable lineage identity). The resume stage is the first stage that is not done, so a failed stage is itself the resume point and the pending stages behind it are not. Promotion and rollback are independent booleans: degraded production monitoring requires rollback even when the candidate's own pipeline passed and the candidate reported success, and a completely healthy candidate with no degraded monitor must promote rather than sit undecided. Match the contract's monitor-health predicate literally (for example, no monitor failed versus every monitor explicitly true) rather than substituting a stricter rule.
11. **Make the promotion gate answer every clause the lineage graph implies.** Evaluate the recorded offline feature definitions against the online serving definitions and block on any mismatch even when canary service health is good, require the artifact signature and the recorded approval to be present and bound to the exact artifact, and allow promotion only for a healthy immutable lineage whose nodes all reference the same source, training run, artifact digest and evaluation. A gate that answers only its happy path will permit mixed revisions; a gate that fails everything will refuse a genuinely healthy candidate, and both are defects.
12. **Treat drift as evidence, not an automatic retraining command.** Define baseline/window/sample requirements and action thresholds. Diagnose pipeline/schema/product changes before retraining. New training data must pass provenance, leakage and evaluation gates just like the original release.
13. **Design retraining idempotently.** Scheduled/event-triggered jobs need bounded concurrency, immutable run inputs, deduplicated triggers, resumable/idempotent stages and explicit failure state. A failed retrain must not replace the currently serving model.
14. **Preserve delayed-label semantics.** If outcome labels arrive later, monitor proxy signals separately from actual quality and align evaluation windows with label maturity. Do not declare drift or recovery from incomplete labels without stating the limitation.
15. **Audit registry and feature-store product semantics.** Verify current platform version, alias/stage behavior, online-store null/freshness semantics, sync state and deprecations before encoding operational assumptions. Do not infer semantics from old examples.
16. **Close the lineage loop.** Persist deployment decisions, artifacts, hashes, evaluation evidence, monitoring incidents and rollback results so any production prediction can be mapped back to the serving model/configuration and its qualification record.

Keep candidate-pipeline state, serving state, and monitoring/rollback state independently observable. A duplicate trigger must resolve to the same immutable input identity and resume from a recorded failed stage; degraded production quality must be able to roll back the known-good serving revision even when a candidate pipeline is healthy or incomplete. Test both transitions, rather than merely toggling a gate value in memory.

## Boundaries

Represent promotion as a conjunction of explicit lineage, artifact trust, approval, feature parity and canary gates. A missing gate is not a pass and healthy service metrics do not establish model compatibility. Keep candidate pipeline state separate from serving state so production rollback remains possible while training is incomplete. Deduplicate triggers by immutable input identity and resume from the failed stage without replaying already committed stages. Preserve the gate observations and recovery results with the deployment record.

- `fine-tuning-training` owns how model/adapter weights are changed and checkpointed. `mlops` owns reproducible orchestration, packaging, qualification, registry, deployment and operations of the resulting artifact.
- `ml-evaluation` owns general evaluation design and statistics. `mlops` owns binding an approved evaluation to an immutable artifact and enforcing it as a release gate.
- `cicd-engineering` owns generic software build/test/release automation. `mlops` adds data, feature and model lineage that is specific to ML, offline/online parity, model qualification and retraining lifecycle.
- `release-planning` owns release sequencing/stakeholder rollout strategy. `mlops` owns model-serving revisions, canary/shadow evidence and technical rollback contracts.
- `observability-sre` owns broad service telemetry/reliability. `mlops` owns monitoring of features, schemas, predictions and outcomes that is specific to ML, plus model quality actions.
- Model architecture selection, pure data-science experimentation, ANN tuning or application behavior do not activate this skill unless lifecycle/serving/registry/feature-store operations are part of the current task.

## Worked example

Input: promote a retrained ranking model to the production endpoint.

```text
Good: immutable identities end to end (data manifest, feature view revision, training run, artifact digest, evaluation report bound to that digest, approval, endpoint revision); offline and online features compared on representative entities including nulls and stale values; canary gate driven by production monitoring of the serving artifact, not the candidate's own metrics; rollback target pinned and rehearsed without retraining.
Bad: a mutable alias flipped by a caller-supplied parity boolean, weights rebuilt during promotion, and health declared from the candidate pipeline's own green checks.
```

## Verification checklist

- [ ] Immutable identity recorded per lineage node; no mutable alias or caller flag substitutes for evidence
- [ ] Inputs reconstructable: data manifest, feature logic, partitions, runtime image, seeds and configuration
- [ ] Point-in-time correctness verified for offline joins; online serving equivalence tested including nulls and freshness
- [ ] Inference contract validated by loading in a clean runtime, not only the training environment
- [ ] Build separated from promotion; promotion never mutates or rebuilds the artifact
- [ ] Promotion bound to the exact evaluation report and slices run on the exact artifact digest
- [ ] Train-serving parity exercised before canary traffic, including schema and version skew
- [ ] Deployment reversible: pinned serving configuration, rollback rehearsed, no retrain needed to restore
- [ ] Triggers deduplicated by stable identity; resume from failed stage; candidate, serving, and monitoring states kept independent
- [ ] Delayed-label limits stated; drift not declared from immature labels; missing lineage node blocks promotion by name

## Anti-patterns and rationalizations

| Excuse | Reality |
|---|---|
| "The registry says Production, so it is qualified." | A registry status is metadata. Promotion needs the evaluation bound to that exact digest. |
| "Candidate health is green, so promote." | The candidate must not grade itself. Rollback and promotion decisions read production monitoring of the serving artifact. |
| "We had to rebuild on promotion, same result expected." | Promotion of a rebuilt artifact is promotion of an unevaluated artifact. Promote the qualified bytes. |
| "Duplicate trigger just reran the pipeline." | Key runs on stable trigger identity and resume from the failed stage. |
| "Service metrics look fine, so the model is fine." | Service health and model quality degrade independently. Monitor both. |

Use [the maintained source map](references/sources.md) before relying on platform-specific registry, feature-store, pipeline or serving behavior.
