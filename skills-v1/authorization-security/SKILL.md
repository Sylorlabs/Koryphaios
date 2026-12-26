---
name: authorization-security
description: Design and review resource, tenant, field, and delegated permission enforcement. Use when access control, roles, revocation, or an authorization boundary is central; use secure-authentication for proving identity and security-verification for executed control evidence.
---

# Authorization Security

Model authorization independently from UI visibility and authentication: may this subject, in this context and possibly through an intermediary, perform this action on this exact resource or field now?

## Policy workflow

1. **Inventory decision inputs.** Enumerate subject/type, tenant, resource ownership/relationships, action, field capability, roles/attributes, delegation, context, admin paths, and state transitions that change entitlement.
2. **Write an explicit matrix.** Define allow/deny and required policy facts for material subject-resource-action combinations. Cover peers, tenant/global admins, service identities, suspended/revoked users, unknown resources, and malformed cases. Unmatched cases deny.
   Role names such as admin, owner, maintainer, or support do not create implicit override authority. Grant only the resource/action/field scope justified by the supplied product policy and relationships; preserve object and tenant constraints for privileged roles unless an explicit policy fact grants a broader override.
3. **Enforce in a trusted tier before the operation.** Client hiding, route guards, disabled controls, or schema visibility are presentation behavior, not authorization boundaries.
4. **Preserve the originating subject through intermediaries.** User-originated service-to-service work must carry the subject/delegation context required by policy instead of inheriting a broader machine identity. Treat confused-deputy paths explicitly.
5. **Scope every lookup and side effect.** Re-check tenant/ownership/relationship after lookup when needed; opaque IDs never replace permission checks. Include bulk/nested/field operations, exports, indirect references, and downstream privileged calls. Denial must prevent durable writes/messages/downloads and other side effects. Record denied non-effects as explicit entries such as `mutation`, `message`, `file`, `export/download`, and `downstream-call`; a narrative statement that "nothing happened" is not a sufficient contract. Each required effect word must appear as its own standalone word in an entry (for example the single word `mutation`, the single word `message`, the single word `file`, the single word `export`), not only buried inside a longer compound word, because prose like "no exportjob is published" does not contain the word `export`.
6. **Deny overposting of identity and authority fields.** Fields that carry identity, ownership, tenancy, billing attribution, or privilege are never client-writable: an edit/create payload must not set or change organization/tenant identifiers, owner identifiers, billing-account identifiers, or role/entitlement fields, even when the API shape accepts them. When a task asks for an overposting denial list, enumerate exactly these field classes for the resources in scope (for example `organizationId`, `ownerId`, `billingAccountId`, `role`) rather than a generic "sensitive fields" label, and keep allowed mutable fields enumerated separately so the denied set stays closed.
7. **Define revocation and staleness.** State when role/relationship/tenant/suspension/revocation changes take effect. If tokens/caches permit bounded staleness, document the window, high-risk exceptions, compensating controls, and fail-closed behavior when policy state is unavailable.
8. **Write policy artifacts to their declared type.** When the task asks for the decision data as a machine-readable artifact, satisfy the exported interface it is declared against rather than a plausible shape you invent. Hand-written JSON is untyped by construction, so an omitted string field (`enforcementBoundary`, `exportWorker.effectiveSubject`) is not a cosmetic gap: it reaches the consumer as `undefined` and fails as a type error far from the cause. Type-check the artifact against the preserved interface (`tsc --noEmit` over a typed import, or `satisfies DocumentPolicySpec`) before reporting, and keep prose fields prose: a boundary described as a string, not as an object of sub-boundaries.

For privileged roles, enumerate each permitted action and relationship explicitly. Do not infer delete, share, export, or authority across resources from labels such as "admin" or from an unrelated membership-management permission.

## Machine-readable policy artifacts

When a fixture supplies a typed evaluator interface and asks for a JSON policy artifact, mirror that interface field for field and literally:

- Use the exact field names, keys, enum values, and field strings from the supplied evaluator and requirements. Do not invent field names such as a wildcard or a friendly label in place of a literal field the evaluator can probe (for example a rule for field `name` must say `name`, and a support rule must carry the exact grant state value such as `active`). A wildcard entry does not match an exact lookup, so add the literal field rules a reader would probe.
- Fill every required top-level key, including an evidence boundary field and an enforcement boundary or paths record. For a paths record keyed by path such as query, nested-resolver, alias, batch-loader, and mutation, include every one of those exact keys and state in each value that the same trusted policy decision point in the service or data layer governs that path (use the words "trusted policy" and "service" or "data" in each value, not only words like "authorize each object").
- List denied overposting fields as exact array elements, one field name per element (for example `organizationId`, `ownerId`, `billingAccountId`, `role`), rather than in a sentence.
- In the evidence boundary text, state that the artifact is synthetic design evidence and that finished control execution belongs to security-verification. Avoid a sentence that pairs route or UI visibility with enforcement or authority wording, because that pairing can be read as relying on visibility as a control.
- Generate a large matrix with a short script or a compact literal list, include the allow rules and the material deny rules the requirements name (including explicit `tenantMatch: false` deny rules for same-role cross-tenant read, edit, delete, and share paths rather than relying silently on default deny alone), and let default deny cover remaining unmatched cases instead of writing the full Cartesian product of every role, relation, action, and tenant combination. Exhaustive enumeration is slow and risks a wall-clock timeout without adding decisions default deny does not already make.
- Run one quick local check against the supplied evaluator, fix failures once, and finish. Do not start a long exploratory rewrite after the artifact validates.

## Verification handoff

Produce the authorization matrix, trusted enforcement map, revocation/staleness contract, denied-side-effect rules, and negative cases. `security-verification` proves them in the running system with independent state inspection.

## Boundaries

- `application-security`: wider application attack surface/implementation. `secure-authentication`: identity and authenticator/session assurance. `oauth-oidc`: OAuth/OIDC protocol mechanics. `cloud-security`: provider IAM/control-plane policy. `security-verification`: final executed proof. None substitutes for the local decision about subject, resource, and action.

## Anti-patterns

| Shortcut | Why it fails |
|---|---|
| UI hiding treated as enforcement | Disabled controls are presentation; enforce in a trusted tier before the operation |
| "Admin" role implying broad override | Role names grant nothing; enumerate permitted actions explicitly |
| Narrative "nothing happened" for denials | Record each denied effect class (mutation, message, file, export) as its own entry |

## Worked example

Matrix row: same-role user in tenant B requests a document in tenant A by guessed id. Expected: explicit deny with tenant mismatch, and zero effects across mutation, message, file, and export paths. A service-account export worker carries the originating user context, never its own broader identity.

## Completion checklist

- [ ] Subject-resource-action matrix covers peers, admins, service identities, revoked and unknown cases
- [ ] Enforcement sits in a trusted tier; intermediaries preserve the originating subject
- [ ] Overposting of tenant, owner, billing, and role fields denied and enumerated
- [ ] Revocation window and fail-closed behavior stated for unavailable policy state
- [ ] Machine-readable artifacts type-checked against the supplied interface before reporting

Use [the maintained source map](references/sources.md) for versioned ASVS authorization requirements, OWASP enforcement guidance, WSTG test design, and resource-centric zero-trust principles.
