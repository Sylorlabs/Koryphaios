---
name: integration-implementation
description: Connect components or external systems through explicit contracts and failure boundaries, including identity, idempotency, retries, timeouts, and reconciliation. Use when the request requires an adapter, provider connection, event feed, or cross-system sync; use integration-fault-testing to prove failure behavior.
---

# Integration Implementation

## Responsibility

Confirm both sides, isolate translation, identity, lifecycle, retries, timeouts, cancellation, versioning, idempotency, and partial failure. Preserve provider-reported truth, keep unknown values unknown, and test drift and degraded dependencies.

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

An inbound event is untrusted until its signature over the raw body verifies against the current secret, and its timestamp falls inside the accepted replay window. Run both checks before deduplication, before canonical reconciliation, and before any durable write. A dedupe store that records an unauthenticated payload lets a forged delivery claim an identifier the genuine event will need later, so the real event is then discarded as a duplicate.

Reject on the raw bytes, never a re serialised body. A stale timestamp and an invalid signature are both rejections, and each carries its own reason in the result so an operator can tell a forged delivery from a delayed one. Only an authenticated identifier enters the dedupe store; a repeated authenticated delivery does nothing further and is neither an acceptance nor a rejection. Rotate secrets so that a previous secret stays acceptable for the overlap window.

## Recover a gap from canonical state

When a delivery is missed, a cursor is skipped, or ordering cannot be trusted, recover from the provider's canonical collection: read the authoritative list from the last position that is still valid and reconcile the local rows against it. Replaying increments from a local cache, or trusting that every identifier arrived, reproduces the gap and can silently drop the events that fell inside it.

Reconciliation must be safe to repeat and must run even when no event arrived, because a quiet period is exactly when a missed delivery stays invisible. The canonical value is authoritative for the final state once the collection read succeeds, so an accepted event updates a row and the reconciliation then confirms or corrects it. Report whether reconciliation ran, and do not report a reconciled state from a cached or unreadable collection.

Compare by stable provider identity, mark absent rows as removed only when the provider says the collection is complete, and advance the checkpoint after the reconciled page commits. Treat the local cache as an accelerator that a full read can always rebuild.

## Commit page progress atomically

For paginated pulls, one page's durable mutations and its checkpoint advance are a single commit invariant: commit them together, and advance the checkpoint only after that commit succeeds. On failure, neither the page nor its checkpoint is partially accepted; restart from the last committed checkpoint and make replay safe with provider idempotency or local upsert/deduplication. Keep the checkpoint in durable shared state; an invocation-local `Map` may optimize work but is never the source of truth.

## Verify the seam

Exercise success, malformed or changed payloads, denied access, timeout after a possible commit, duplicate input, cancellation, and recovery where relevant. Use contract fixtures for reproducibility and a configured sandbox or authorized integration environment for real transport and provider behavior. Identify mocked or unavailable boundaries explicitly. Payment, email, and webhook lifecycle rules belong to their narrower children; `verification` owns the final completion verdict.

## Completion evidence

- Versioned boundary mapping, identity/authority contract, and preserved provider errors
- Observed retry, partial-commit reconciliation, compatibility, and cancellation behavior
- Tested environment and remaining external-service evidence gaps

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
- [ ] Inbound events authenticated on raw bytes (signature plus replay window) before dedupe, reconciliation, or durable writes
- [ ] Gap recovery reads canonical provider state, is safe to repeat, and runs even with no new events
- [ ] Pagination commits mutations and checkpoint atomically; checkpoint lives in durable shared state
- [ ] Success, malformed payload, denied access, duplicate, timeout, cancellation, and recovery exercised; mocked boundaries labeled

## Anti-patterns and rationalizations

| Excuse | Reality |
|---|---|
| "Dedupe first, then verify the signature." | An unauthenticated payload can claim an identifier the genuine event needs later, and the real event is then discarded as a duplicate. Authenticate on raw bytes first. |
| "A timeout means it failed, so retry the mutation." | A timeout does not say whether the side effect committed. Reconcile through the provider contract before replaying. |
| "Backoff and jitter make retries safe." | They spread transient retries. They do not make a non-idempotent operation safe or fix a permanent validation error. |
| "Just replay the missed increments from cache." | Replaying from a local cache reproduces the gap. Recover from the canonical collection and advance the checkpoint after commit. |
| "Cancellation stops the operation." | Cancellation stops local waiting when that is all the provider supports. State whether remote work was canceled, is still running, or needs reconciliation. |

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
