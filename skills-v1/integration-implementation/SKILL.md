---
name: integration-implementation
description: Connect components or external systems through explicit contracts and failure boundaries, including identity, idempotency, retries, timeouts, and reconciliation. Use when the request requires an adapter, provider connection, event feed, or cross-system sync; use integration-fault-testing to prove failure behavior.
---

# Integration Implementation

## Responsibility

Confirm both sides, isolate translation, identity, lifecycle, retries, timeouts, cancellation, versioning, idempotency, and partial failure. Preserve the truth reported by the provider, keep unknown values unknown, and test drift and degraded dependencies.

## Hierarchy and routing

- Broader skills: implementation.
- Narrower children: email-delivery, payment-integration, webhook-integration.
- Required skills: verification.

## Map meaning before transport

Trace a representative request or event from caller to provider and back. Record stable identities, units, null versus missing values, ordering, version negotiation, ownership, and authoritative state. Keep translation in the adapter and preserve provider errors rather than converting an unknown result into an empty success. Check existing consumers before changing a mapping.

## Resolve partial outcomes

A timeout does not establish whether a side effect committed. Use the provider's idempotency or status/reconciliation contract before replaying an ambiguous mutation. Bound the total deadline and retry count, identify the retry-owning layer, and inspect SDK retries before adding another loop. Backoff and jitter can spread transient retries; they do not make a non-idempotent operation safe or repair a permanent validation/authorization error.

Cancellation stops local waiting only when that is all the provider supports. State whether remote work is canceled, still running, or requires later reconciliation. Define how late results, duplicate deliveries, expired credentials, and incompatible payload versions affect durable state.

## Authenticate before you remember

For inbound events, validate authenticity and any replay protection required by the actual provider contract before recording event identity or applying effects. For a signed webhook whose signature covers raw bytes and a timestamp, verify those bytes against allowed secrets and check the declared replay window before deduplication or canonical reconciliation triggered by the event. An unauthenticated payload must not occupy an identifier that a genuine event needs later. Outbound polling and other transports use their documented credential, transport, and version contracts instead of inventing a webhook signature requirement.

For raw-byte signatures, never reserialize the body before verification. Preserve distinct invalid-signature and stale-timestamp evidence without disclosing sensitive details. Only an authenticated identity enters the dedupe store. A repeated authenticated event follows the documented replay/acknowledgment contract without additional business effects. Support secret rotation overlap only as the provider contract permits; consult the webhook specialist for its delivery and authentication semantics.

## Recover a gap from canonical state

When a delivery is missed, a cursor is skipped, or ordering cannot be trusted, use the provider’s available authoritative recovery contract: a canonical collection, snapshot, status lookup, or durable replay API. For a supported list recovery, read from the last position that is still valid and reconcile local rows against it. Replaying increments from a local cache, or trusting that every identifier arrived, can silently reproduce a gap. If no authoritative recovery API exists, preserve the unresolved state and document the recovery limitation.

Reconciliation must be safe to repeat. When events may be missed without a gap signal, schedule or trigger an authorized recovery check even during quiet periods. Apply the provider’s authoritative identity, ordering/version, and completeness guarantees so stale snapshots cannot overwrite newer state. Report whether reconciliation ran; do not report a reconciled state from a cached or unreadable collection.

Compare by stable provider identity, mark absent rows as removed only when the provider says the collection is complete, and advance the checkpoint after the reconciled page commits. Treat the local cache as an accelerator that a full read can always rebuild.

## Commit page progress atomically

For paginated pulls, one page's durable mutations and its checkpoint advance are a single commit invariant: commit them together, and advance the checkpoint only after that commit succeeds. On failure, neither the page nor its checkpoint is partially accepted; restart from the last committed checkpoint and make replay safe with provider idempotency or local upsert/deduplication. Keep the checkpoint in durable shared state; an invocation-local `Map` may optimize work but is never the source of truth.

## Verify the seam

Exercise success, malformed or changed payloads, denied access, timeout after a possible commit, duplicate input, cancellation, and recovery where relevant. Use contract fixtures for reproducibility and a configured sandbox or authorized integration environment for real transport and provider behavior. Identify mocked or unavailable boundaries explicitly. Payment, email, and webhook lifecycle rules belong to their narrower children; `verification` owns the final completion verdict.

## Completion evidence

- Versioned boundary mapping, identity/authority contract, and preserved provider errors
- Observed retry, partial-commit reconciliation, compatibility, and cancellation behavior
- Tested environment and remaining gaps in evidence about external services

## Worked example

Input: polling a provider collection whose events also arrive as webhooks, with occasional missed deliveries. Shape that satisfies this skill:

```text
Inbound webhook: verify the signature over the raw body and the timestamp replay window BEFORE deduplication or any durable write. Reject with distinct reasons (invalid signature vs stale timestamp). Only an authenticated identifier enters the dedupe store; a repeated authenticated delivery is a no-op, neither acceptance nor rejection.
Missed-delivery recovery: read the provider's canonical collection from the last valid checkpoint and reconcile local rows by stable provider identity. Run reconciliation even in quiet periods, because a missed delivery is invisible exactly then.
Page commit: one page's mutations and its checkpoint advance commit together. On failure neither is partially accepted; restart from the last committed checkpoint and make replay safe.
Retries: bound total deadline and count, name the retry-owning layer, inspect SDK retries before adding a loop. Backoff does not make a non-idempotent operation safe.
```

## Verification checklist

- [ ] Boundary mapped from caller to provider and back: identities, units, null versus missing, ordering, version negotiation, authoritative state
- [ ] Translation isolated in the adapter; unknown values stay unknown and provider errors are preserved, never converted to empty success
- [ ] Ambiguous outcomes (timeout after possible commit) resolved through idempotency or status/reconciliation before replay
- [ ] Inbound events, if present, authenticated under the actual provider contract before effect/dedupe; raw bytes and replay window checked for the signed-webhook contract
- [ ] When gap recovery is part of the contract, it reads authoritative provider state or replay, is safe to repeat, covers silent gaps where applicable, and labels unsupported recovery
- [ ] If paginated sync advances a checkpoint, mutations and checkpoint commit atomically in the authoritative durable state
- [ ] For paginated sync, duplicate pages do not repeat logical effects, newer corrected records apply under the version policy, and interruption resumes from the last fully committed page rather than memory-only progress
- [ ] When present, provider Retry-After, documented version rejection, and resume contracts are exercised; distinct error classes are verified against deterministic vectors
- [ ] Success, malformed payload, denied access, duplicate, timeout, cancellation, and recovery exercised; mocked boundaries labeled

## Common mistakes and rationalizations

| Excuse                                              | Reality                                                                                                                                                                 |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Dedupe first, then verify the signature."          | An unauthenticated payload can claim an identifier the genuine event needs later, and the real event is then discarded as a duplicate. Authenticate on raw bytes first. |
| "A timeout means it failed, so retry the mutation." | A timeout does not say whether the side effect committed. Reconcile through the provider contract before replaying.                                                     |
| "Backoff and jitter make retries safe."             | They spread transient retries. They do not make a non-idempotent operation safe or fix a permanent validation error.                                                    |
| "Just replay the missed increments from cache."     | Replaying from a local cache reproduces the gap. Recover from the canonical collection and advance the checkpoint after commit.                                         |
| "Cancellation stops the operation."                 | Cancellation stops local waiting when that is all the provider supports. State whether remote work was canceled, is still running, or needs reconciliation.             |

Use [the maintained source map](references/sources.md) for facts that depend on versions and for source conflicts.
