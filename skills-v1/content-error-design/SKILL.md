---
name: content-error-design
description: Design user-facing labels, instructions, status, errors, diagnostics, and recovery language that helps people understand and act. Use when a task requires content design, error messages, microcopy, status text, diagnostic wording, or recovery copy.
---

# Content and error design

Write for the reader's decision and next useful action, not for internal implementation vocabulary. Establish the audience, task, actual system state, urgency, impact, vocabulary, and what action is genuinely available. Say only what the system can support. Preserve uncertainty when commit, sync, permission, recovery, or remote state is unknown; never turn an inference into a confident diagnostic claim.

Design the relevant language as a state family: orientation, instructions, empty states, progress, partial completion, cancellation, warnings, permissions, unavailable/offline/degraded states, validation, failure, recovery, and success should use consistent terms and never contradict one another. Empty results are not failed loads. For a user-correctable error, identify the affected item using its visible label or useful source location and give a concrete correction when known and safe to disclose. Do not blame a person for service failure, capacity, policy, permissions, or an unknown root cause.

Bind copy to supplied state/category IDs, authoritative triggers, impact/uncertainty, exact text, safe dynamic fields, and available action labels/effects. Missing facts stay unresolved. Distinguish automatic recovery from reader action; offer recovery, support, timing or retention/loss claims only when supported. Explain when no fix exists. For partial completion, name affected items. Local save is not remote sync; requested cancellation is not confirmed cancellation.

Preserve diagnostic identifiers/context when they materially help support or debugging, but never expose secrets, tokens, private data, exploit detail, or unsupported internals. Avoid vague codes, cute distress language, false reassurance, urgency expressed in all capitals, or a bare "try again." Retry language is valid only when retry is safe/reasonable and the message still explains what happened.

Review wording in the actual surface, including localization expansion, constrained layouts, assistive output, interruption, and long running operations. Verify comprehension and actionability with representative evidence when the wording is consequential; grammar approval is not usability evidence.

Check success, failure and failed/unavailable recovery against state facts. Record trigger, expected understanding/action, method, actual result and evidence. Mark proposed reader/assistive checks unexecuted.

Preserve any supplied artifact schema, field names, and machine format exactly. Complete the smallest required parseable artifact before adding optional rewrite examples or secondary explanation. A required artifact still containing TODO, placeholder, or stub text at submission is a missing artifact, not a partial draft: replace every stub with substantive content (or the explicitly unresolved marker the schema allows) and re-read each required file before reporting completion. If output space is constrained, keep required evidence and valid syntax first.

Derive severity, variant labels, and prior-check status only from supplied packet evidence; never assert unobserved warning or error variants or that earlier checks passed. Keep capability and fix suggestions conditional on structured packet evidence and never promise a capability the packet does not establish.

Preserve evidence ownership. A comparison or report that the evaluation harness owns is always recorded as external, never as unavailable, because its absence from your bundle is not the same as the evidence not existing. Mark other evidence you could not obtain as unavailable with the reason. Label proposed wording and unverified product records as inferred or assumption rather than observed when only titles or specifications are supplied. Never cite assertions from a validation script unless that script file is actually produced and included in the deliverable bundle, and never label evidence you did not produce as produced.

Keep behavior/state transitions with `interaction-design`, organization with `information-architecture`, styling with `visual-interface-design`, formal accessibility conformance with accessibility specialists, and implementation error handling with engineering.

## Examples

- Weak: "Something went wrong. Please try again." The reader learns no state, no impact, and no available action.
- Strong, when the system knows upload has not begun: "Your draft is saved on this device only. Sync is unavailable, so it is not on the server yet. [Retry sync] [Keep editing]" Show those actions only if available and safe. After a timeout with unknown remote commit, distinguish that state: "Your draft is saved on this device. We couldn’t confirm whether sync finished." Offer a status check or other recovery only if the product supports it; do not imply it is safe to resubmit. The state, uncertainty and real choices stay visible.

## Anti-patterns

| Pattern                                                      | Why it fails                                               | Correction                                                       |
| ------------------------------------------------------------ | ---------------------------------------------------------- | ---------------------------------------------------------------- |
| Internal vocabulary in user copy (queue, null, upstream 502) | Readers cannot map it to a decision                        | Name the visible item and the next useful action                 |
| Bare "try again" with no state                               | Implies retry is safe and sufficient when neither is known | Explain what happened; offer retry only when safe and reasonable |
| Empty results written as failed loads                        | Conflates a true zero with an error                        | Keep empty, progress, partial, and failure states distinct       |
| Confident copy over unknown commit/sync state                | Turns an inference into a false diagnostic claim           | Preserve uncertainty in the wording                              |

## Verification checklist

- [ ] Every state in the family (empty, progress, partial, failure, recovery, success) checked for consistent terms
- [ ] Each message names affected item, impact, and a genuinely available action, or explains why none exists
- [ ] No secrets, tokens, or unsupported internals exposed; diagnostic IDs kept only where they help support
- [ ] Wording reviewed in the real surface: localization expansion, constrained layout, assistive output
- [ ] Consequential wording comprehension-checked with representative evidence, not grammar approval alone

[Sources](references/sources.md).
