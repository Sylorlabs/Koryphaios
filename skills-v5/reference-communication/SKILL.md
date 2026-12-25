---
name: reference-communication
description: Create precise, versioned lookup documentation with authoritative fields and validated examples. Use when writing API, CLI, configuration, schema, or error references; not for tutorials, runbooks, architecture narratives, or implementation without a reference artifact.
---

# Reference Communication

Optimize for exact retrieval, not narrative teaching. A reference is trustworthy only if a reader can map each documented item back to the authoritative definition or active implementation and can tell what version/scope the fact belongs to.

## Workflow

1. Define the reference surface and version boundary: API/service version, command release, configuration/schema dialect, product edition, language/runtime, platform, generated artifact revision, or repository commit/tag. Do not merge incompatible versions into one timeless table.
2. Identify the source-of-truth hierarchy. Prefer normative specifications and generated schemas/IDL/OpenAPI where they govern; then active parser/handler/configuration code and tests; then maintained docs/examples. If generated schema and normative specification disagree, preserve the authoritative precedence for that technology and flag the inconsistency. Do not flatten distinct authoritative layers into one guessed generic shape: a generated schema can remain authoritative for declared fields while an active validator owns defaults/nullability and handlers own runtime-only errors.
3. Inventory coverage before writing. Enumerate endpoints/operations, commands/subcommands/flags, configuration keys, schema properties, enum values, errors, events, or other reference units from the source of truth so undocumented omissions are detectable.
4. For each applicable item capture exact semantics:
   - canonical name/path/signature;
   - type/shape and required/optional status;
   - default and whether it is explicit, computed, inherited, or absent;
   - units, ranges, enum/format constraints, and mutual/dependency rules;
   - lifecycle/deprecation/availability and compatibility scope;
   - errors/status codes/failure conditions where relevant;
   - security/permission/scope requirements where relevant;
   - minimal examples tied to the documented version.
5. Distinguish `omitted`, `null`, empty, defaulted, and inferred values when the system does. Read the actual representation used by the active source before transforming it: for example, a validator may expose an `omittedDefaults` map and a `nullAllowed` list rather than per-field objects. Preserve the requested output shape and semantics instead of inventing a normalized representation. Do not manufacture a default because an example repeatedly uses one.
6. When the task identifies stale prose-only fields, errors, aliases, or examples, explicitly account for them as ignored/conflicting stale material while deriving the published facts from active sources. Do not silently drop the stale-item inventory when the reference contract requires showing what was excluded.
7. Validate examples against the real schema/parser/CLI/API/test fixture where practical. A syntactically plausible example is not evidence that the target accepts it. Label illustrative examples if validation is unavailable.
8. Structure for lookup: stable headings, consistent field order, searchable canonical names, tables where they improve exact comparison, and cross-links rather than duplicated definitions. Keep rationale and procedures brief or link to the appropriate explanation/how-to artifact.
9. Run a coverage/fidelity review: source units documented, documented units still exist, names/types/defaults/constraints/errors match source, examples validate, deprecated/versioned behavior is scoped, stale-only material is accounted for, and aliases do not silently create duplicate canonical entries.

## Boundaries

- `documents-communication` supplies inherited factual/format discipline.
- `instructional-communication` owns ordered procedures and task completion; a reference may be linked from a how-to but should not become a long step sequence.
- `technical-communication` owns architecture, mechanism, rationale, and design decisions; reference keeps explanatory context only when necessary to interpret lookup semantics.
- `repository-research` establishes which code/schema/version is authoritative when the source-of-truth path is unclear.
- Domain/API/CLI/configuration engineering skills establish behavior and may generate source artifacts; this skill documents verified behavior and does not authorize implementation changes.

## Failure and recovery

- If schema/code/docs disagree, do not average them. Establish authoritative/active behavior, document the conflict, and lower confidence where runtime evidence is missing.
- If coverage cannot be enumerated, state that the reference is partial rather than presenting it as exhaustive.
- If a default is computed dynamically or environment-dependent, describe the rule/source instead of freezing one observed value as universal.
- If examples cannot be validated, label them illustrative and avoid claiming they are executable.
- If multiple supported versions differ materially, split or annotate entries by version rather than hiding compatibility differences.

## Worked example

Documenting a configuration key `retry.limit` for release 2.4:

- Source of truth: the generated schema declares the field and its type. The active validator owns the default (computed when the profile is `strict`, absent otherwise) and the handler owns the runtime error when the value exceeds the cap.
- Entry written from those layers without flattening them: name `retry.limit`, type integer, optional, default rule stated as computed-by-profile rather than frozen to one observed value, constraint (0 to 10), error `E_RETRY_RANGE` on violation, minimal example validated against the parser for release 2.4.
- Coverage check: the key is enumerated from the schema inventory, so its presence in the reference is proven against the source list, not remembered from prose docs.
- Stale-material accounting: an older prose guide mentions `retry.count`, a renamed key. The reference records it as ignored stale material instead of silently dropping it or publishing a duplicate canonical entry.

Version boundary is stated in the heading scope: these facts describe release 2.4 only.

## Anti-patterns

| Excuse | Reality |
|---|---|
| "The example uses 3 everywhere, so 3 is the default" | Repeated example values are not defaults. Read the active source before transforming anything. |
| "Schema and docs disagree, average them" | Establish the authoritative precedence, document the conflict, and lower confidence where runtime evidence is missing. |
| "A plausible example is good enough" | Validate examples against the real schema, parser, CLI, or a test fixture where practical. Label unvalidated ones illustrative. |
| "One timeless table for all versions" | Split or annotate by version when supported versions differ materially. |
| "Omitted, null, and empty are the same thing" | They are distinct states when the system distinguishes them. Preserve the system's actual representation. |
| "Coverage is complete because the doc is long" | Enumerate coverage from the source of truth so omissions are detectable. |

## Verification checklist

- [ ] Reference surface and version boundary stated (API, CLI, schema dialect, edition, commit or tag)
- [ ] Source-of-truth hierarchy applied layer by layer, conflicts flagged not averaged
- [ ] Coverage inventoried from the source of truth before writing
- [ ] Each item captured with name, type, required status, default kind, constraints, lifecycle, and errors
- [ ] `omitted`, `null`, empty, defaulted, and inferred kept distinct as the system distinguishes them
- [ ] Examples validated against the real schema, parser, CLI, or fixture, or labeled illustrative
- [ ] Stale-only fields, aliases, and examples explicitly accounted for
- [ ] Coverage and fidelity review run: documented units exist, match source, and stay version-scoped

Use [the maintained source map](references/sources.md) when refreshing API/schema/reference or skill-authoring guidance.
