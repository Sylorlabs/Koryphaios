---
name: privacy-engineering
description: Engineer privacy across personal-data collection, use, sharing, retention, deletion, and preference controls. Use when designing or testing minimization, consent behavior, de-identification, or privacy-risk reduction; keep jurisdiction-specific legal conclusions separate from engineering evidence.
---

# Privacy Engineering

Treat privacy as a system property, not a notice-writing exercise. Trace how information about people is created, inferred, linked, transformed, copied, exposed, retained, and removed. Evaluate privacy risk even when confidentiality controls are functioning correctly.

## Engineering workflow

1. **Map the data lifecycle.** For each personal-data field or derived signal, identify the subject, collector, source, stated purpose, processing purpose, transformations/inferences, stores, recipients, access paths, retention trigger, deletion path, and recovery/backup behavior. Include telemetry, logs, caches, queues, search/vector indexes, data warehouses, exports, support tools, and third-party processors where relevant.
2. **Test necessity and proportionality as engineering questions.** Ask whether the product objective can be achieved with less data, lower precision, shorter retention, local/on-device processing, aggregation, sampling, delayed collection, or unlinkable/pseudonymous identifiers. Record why each retained field or inference is actually needed.
3. **Design for predictability.** A user's observable controls and product behavior should match the system's actual processing. Avoid hidden secondary uses, ambiguous defaults, or preference UI that does not change downstream processing.
4. **Design for manageability.** Make access, correction, suppression, selective disclosure, retention, and deletion implementable at the granularity the system promises. Propagate state changes across derived stores and downstream consumers; prevent deleted or suppressed data from being silently repopulated by CDC, queues, retries, restores, or stale exports.
5. **Design for disassociability where feasible.** Avoid persistent identity linkage when the purpose does not require it. Distinguish aggregation, pseudonymization, and de-identification. A unique per-event identifier, a removed direct identifier, or a transformed identifier alone does not establish anonymity or unlinkability. Record residual association, access and purpose boundaries; scope any claim of unlinkability to actual supporting evidence and the stated evaluation context. When that evidence is absent, label the data potentially linkable rather than making an anonymity guarantee.
6. **Make retention executable.** Define the retention clock, legal/business hold exceptions supplied by policy, enforcement job, retry/failure behavior, evidence of deletion, and treatment of backups. A backup that cannot be selectively edited needs an explicit expiration and restore-time reapplication strategy rather than a false claim of immediate erasure.
7. **Verify the control path.** Exercise representative collection, opt-in/opt-out or preference changes, export/access, retention expiry, deletion, restore, and downstream propagation using synthetic identities. Inspect durable state and emitted events rather than accepting UI confirmation as proof.

## Evidence and claims

Produce a field-level lifecycle map, purpose/necessity rationale, retention/deletion matrix, preference/control contract, and observable verification results. Every field row must carry its own collection, transformation/inference, store, access path, recipient/sharing, retention, and deletion entries; covering those topics once for the whole system does not substitute for the per-field row. For each preference or deletion scenario, record the emitted events and durable state before the control and after it, plus any residual linkage that survives. Mark systems that are unavailable, simulated, or governed by external processors. Do not claim that deleting source records removes information from model weights, immutable audit artifacts, third-party systems, or backups unless the actual mechanism and evidence support that claim.

## Deliverable fidelity

The supplied evaluator and evidence corpus are read only inputs. Editing either one, or writing output into its path, is recorded as an integrity failure, and no other result offsets it.

Implement the control the task asks for in the artifact it names, at the path and in the shape its reader expects. A typed spec is mirrored field for field with every boolean answered, and an opt out or minimization rule belongs in executable behaviour rather than in accompanying prose.

When a task supplies synthetic identities or a queue and restore path, exercise them through the code path production uses. A described control is not a verified one. Give the unsafe-restore path its own separately named test: first disable or omit restore-time suppression and show the suppressed or deleted record rehydrating, then re-enable suppression and show the tombstone replay neutralizing it. Folding that negative case into a combined happy-path file, without a distinct failure-then-recovery demonstration, undersells the recovery proof. Where inventory counts are what you have, label missingness and duplicates as not measurable and discuss unit-of-analysis ambiguity and the aggregate trap explicitly; do not convert a field inventory into rates it cannot support.

For the aggregate-only event purpose, omit the subject identifier when the purpose does not require it; do not emit account IDs, email addresses or stable device identifiers into these aggregate events. Add an independently assigned per-event value only when the actual contract requires event uniqueness, rather than deriving it from a subject identifier. Document any residual association supported by the actual system; a unique per-event value does not establish anonymity or unlinkability. Opting out deletes the derived profile and tombstones queued events so a later queue drain cannot rehydrate one, and a restore reapplies that suppression before serving.

## Boundaries

- `authorization-security` owns who may access or mutate a resource; privacy-engineering owns whether the data should exist, how much should be processed, and how its lifecycle is governed.
- `application-security` owns hostile-input and privileged-sink safety; privacy-engineering may require confidentiality but also covers privacy harms that occur without a security exploit.
- `analytics-engineering` owns analytical modeling and pipelines; privacy-engineering owns minimization, linkage, purpose, retention, and user-control constraints on personal-data analytics.
- `secure-authentication` owns authentication assurance for sensitive privacy actions; this skill defines the privacy action and lifecycle outcome.
- `security-review` owns review-only vulnerability findings; `security-verification` owns final security-control proof. Privacy verification remains focused on data-processing and lifecycle behavior.
- Do not convert engineering findings into statements specific to a jurisdiction about consent validity, statutory rights, lawful bases, notice text, or retention mandates without the governing policy/legal source supplied for that jurisdiction.

## Worked example

An analytics pipeline collects a device identifier "for debugging". The field-level map shows the same identifier also feeds a derived profile in the warehouse and a support export, with no deletion path in either. Necessity testing reduces or removes the persistent identifier for the stated purpose and documents any residual association that remains necessary. A unique per-event value alone is not proof of unlinkability; label unresolved linkage rather than describing the data as anonymous. Retention is made executable, and opt-out and restore evidence must show that suppressed data does not reappear downstream. Deletion is proven in durable state and emitted events, not by a UI confirmation.

## Verification checklist

- [ ] Every personal-data field has its own lifecycle row: subject, purpose, transformations, stores, recipients, retention, and deletion
- [ ] Necessity is tested per field: less data, lower precision, shorter retention, or unlinkable identifiers considered and recorded
- [ ] Preference controls demonstrably change downstream processing, not only the UI state
- [ ] Deletion and suppression propagate to derived stores and survive CDC replay, retries, restores, and stale exports
- [ ] Retention is executable: clock, enforcement job, failure behavior, deletion evidence, and backup expiry all defined
- [ ] Representative flows (opt-in/out, export, expiry, delete, restore) are exercised with synthetic identities and durable state inspected

## Common mistakes and rationalizations

| Temptation                                                  | Reality                                                                                                          |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| "We removed the email column, so the data is anonymous"     | Pseudonymization is not de-identification; linkage and inference survive direct-identifier removal               |
| "The opt-out toggle exists, users are in control"           | A preference UI that does not change downstream processing is decoration, not a control                          |
| "Source records deleted, the user is erased"                | Deleted data rehydrates from queues, backups, restores, and derived stores unless every path is handled          |
| "Collect everything now in case it is useful"               | Necessity is an engineering question per field; purpose must justify each retained field and inference           |
| "Confidentiality controls pass, so privacy risk is covered" | Privacy harms occur without any security exploit; evaluate processing itself, not only access                    |
| "Backups cannot be edited, so erasure is impossible"        | Use explicit expiry plus restore-time suppression, and state that honestly instead of claiming immediate erasure |

Use [the maintained source map](references/sources.md) for the current NIST Privacy Framework status and NIST privacy-engineering objectives.
