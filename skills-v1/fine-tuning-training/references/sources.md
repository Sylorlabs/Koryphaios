# Source map

`fine-tuning-training` is individually authored for V1; empirical qualification is tracked separately in the audit/evaluation ledger. Managed fine-tuning availability and supported base models are highly volatile; refresh provider eligibility and deprecation pages immediately before proposing or executing a hosted training run.

## Qualification basis

- Package authorship is independent from empirical qualification; the audit/evaluation ledger is authoritative for qualification status.
- Hierarchy: broader implementation.
- Routing: five positive, five near-neighbor negative, three compound/ambiguous, and three adversarial held-out cases through the real resolver.
- Full-task evaluation: two individual scenarios with six falsifiable checks, same-model skill/no-skill pairing, regression retention, and blind semantic judging.
- Source discipline: authoritative/spec/reference sources outrank community patterns when they conflict; runtime evidence outranks examples for behavioral claims.

## Evidence boundary

The package-local checks validate metadata, source-map freshness, routing, task-contract shape, and the registered synthetic concept scorers. They do not run a provider training job, exercise a real GPU/tokenizer/runtime, prove label or benchmark contamination absence in an external corpus, calibrate a live grader, reload a real adapter, measure production serving, or exercise rollback. Those receipts remain explicit prerequisites for promotion.

## Maintained sources

- **OpenAI fine-tuning best practices**: https://developers.openai.com/api/docs/guides/fine-tuning-best-practices
  - Scope: OpenAI guidance reviewed 2027-01-01, with archived training recommendations.
  - Use: Self-serve training shut down 2026-12-15; existing models can serve until their bases retire. Use held-out tasks to compare a replacement. Data-quality, quantity and training recommendations are historical background, not active training API evidence.
  - Verified: 2027-01-01; refresh after 7 days.
- **OpenAI supervised fine-tuning**: https://developers.openai.com/api/docs/guides/supervised-fine-tuning
  - Scope: OpenAI SFT guidance reviewed 2027-01-01; historical workflow archived.
  - Use: Current guidance is for existing model inference, shutdown-aware migration and safety checks. The preserved SFT workflow illustrates eval-first design, datasets and model comparisons but no longer establishes an available OpenAI self-serve training service.
  - Verified: 2027-01-01; refresh after 7 days.
- **OpenAI model optimization (formerly DPO guidance)**: https://developers.openai.com/api/docs/guides/model-optimization#fine-tuning-methods
  - Scope: Prior fine-tuning-methods anchor now resolves to general model optimization guidance; reviewed 2027-01-01.
  - Use: The previously cited DPO method section is gone. The current guidance proposes using the preferred responses from saved DPO pairs as few-shot examples and validating on held-out inputs. It does not establish current hosted DPO job creation.
  - Verified: 2027-01-01; refresh after 7 days.
- **OpenAI Fine Tuning API reference**: https://developers.openai.com/api/reference/resources/fine_tuning
  - Scope: OpenAI Fine Tuning API reference reviewed 2027-01-01; job and grader routes marked deprecated.
  - Use: Reference schemas are historical; the separately cited shutdown notice states that self-serve job, permission, grader and limit endpoints are unavailable. Do not infer RFT availability or suitability from endpoint documentation; require a supported runtime and valid task objective.
  - Verified: 2027-01-01; refresh after 7 days.
- **OpenAI model optimization**: https://developers.openai.com/api/docs/guides/model-optimization
  - Scope: OpenAI model-optimization guidance reviewed 2027-01-01.
  - Use: Measure a baseline on representative inputs, compare prompting on held-out cases, and consider replacing existing fine-tuned models. The self-serve fine-tuning path is closed.
  - Verified: 2027-01-01; refresh after 14 days.
- **OpenAI evals**: https://developers.openai.com/api/docs/guides/evals
  - Scope: rolling OpenAI Evals documentation reviewed 2026-11-07.
  - Use: explicit test-data schemas, reference-label separation, grader-backed runs and the current read-only/shutdown transition for the hosted Evals surface.
  - Verified: 2026-11-25; refresh after 14 days.
- **OpenAI graders**: https://developers.openai.com/api/docs/guides/graders
  - Scope: rolling OpenAI grader documentation reviewed 2026-11-07.
  - Use: item/sample namespaces, deterministic versus model graders, score ranges, grader calibration and reward-hacking controls; the documented transition status is not treated as runtime availability.
  - Verified: 2026-11-25; refresh after 14 days.
- **OpenAI deprecations**: https://developers.openai.com/api/docs/deprecations
  - Scope: Official lifecycle notice reviewed 2027-01-01; early training shutdown and underlying-model inference dates.
  - Use: OpenAI self-serve fine-tuning API and dashboard shut down 2026-12-15, superseding the prior 2027-01-06 new-job date. Job/history, checkpoint permission, standalone grader and limit endpoints return HTTP 410. Existing inference follows the base-model shutdown; listed GPT-4o and GPT-4.1 bases retire 2027-01-14. No account access or live training verified.
  - Verified: 2027-01-01; refresh after 3 days. This review does not verify any account's eligibility or a live training run. Other entries retain their own verification dates; this is not a blanket source refresh.
- **Hugging Face Transformers PEFT integration**: https://huggingface.co/docs/transformers/en/peft
  - Scope: rolling Transformers PEFT documentation reviewed 2026-11-07.
  - Use: adapter-only training/checkpoint behavior, resume/distributed mechanics, base-model resolution and current adapter serving/hotswap semantics.
  - Verified: 2026-11-25; refresh after 30 days.
- **Hugging Face PEFT checkpoint format**: https://huggingface.co/docs/peft/en/developer_guides/checkpoint
  - Scope: rolling PEFT checkpoint documentation reviewed 2026-11-07.
  - Use: adapter weights/config, base-model identity, safetensors and portable reload requirements.
  - Verified: 2026-11-25; refresh after 30 days.

## Interpretation rules

- Verify the actual provider/account/base-model training eligibility and serving lifetime before designing hosted experiments. A historical fine-tuning example is not evidence that new jobs can still be created.
- Require a measured base-model gap and an evaluation before training. Prefer prompting, retrieval, tools, product logic or a different base model when those solve the problem without changing weights.
- SFT, DPO and RFT optimize different signals. Match the objective to demonstrations, preference pairs or a robust measurable reward rather than selecting an algorithm because it is available.
- Split and deduplicate before optimization, keep the decision holdout out of training/checkpoint selection, and preflight the exact tokenized/serialized examples for silent truncation.
- Audit label leakage separately from duplicate leakage: target labels, references, reward/grader outputs, post-outcome fields and teacher prompts must not become input features or evaluator instructions. Quarantine a contaminated holdout instead of silently deleting observed cases.
- Training loss or reward is not the release metric. Select checkpoints on validation and compare the chosen artifact against the untouched base on target, regression and appropriate safety slices.
- A PEFT adapter is inseparable from its base-model/tokenizer/config identity. Preserve both, prove fresh-process reload, and test merged serving variants rather than assuming equivalence.
- Persist enough data/code/config/checkpoint/runtime provenance to reproduce the model and define an executable rollback that does not depend on retraining.
- Treat hosted evaluator/training surfaces as volatile dependencies. A current documentation page supports planning only; account eligibility, successful training, grader execution, serving, and rollback each need their own receipt.
