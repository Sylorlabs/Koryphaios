---
name: task-routing
description: Universal router that classifies each request and loads the smallest evidence-supported local skill set. Use when handling any Koryphaios task; the host loads it before specialist guidance.
---

# Task routing

Routing classifies; it grants no execution authority. Route from the requested outcome and positive evidence: task kind, medium, topology, language/runtime, toolkit, domain, and repository state. Ignore incidental, historical, pasted, or negated technology mentions.

Prefer the smallest specific bundle. Add only required dependencies, preserve near-neighbor boundaries, and surface conflicts. Re-route only after material task or evidence changes.

Use broader skills for shared principles and children for their narrower responsibilities. Parents do not authorize unrelated specialist work. Facets add a relevant perspective without replacing the selected skill or its evidence requirements. Complete selected entrypoints must remain available under context pressure; trim optional resources or report insufficient capacity rather than silently discarding constraints.

Report context cost or omitted guidance when budget pressure matters. For source-sensitive routing details, read [references/sources.md](references/sources.md).

## When to use

Use for every incoming request before specialist work. This skill classifies only; it grants no execution authority and performs no specialist work itself.

## Workflow

1. Read the requested outcome, not incidental mentions. 2. Classify task kind, medium, topology, language or runtime, toolkit, domain, and repository state from positive evidence. 3. Ignore quoted, historical, pasted, negated, or fixture-only technology mentions. 4. Select the smallest specific bundle: one primary skill per independently requested outcome, plus only the required dependencies and facets that add a material perspective. Use a single primary when one owner can cover the outcome, and keep distinct owners explicit for compound requests. 5. Preserve near-neighbor boundaries and surface conflicts instead of merging them. 6. Re-route only after a material task or evidence change, and say what changed.

## Worked examples

**Example: incidental mention.** Input: a report quoting an old framework problem, request is a CSS spacing fix. Output: route to the styling task only; the quoted framework is not a live trigger. **Example: compound request.** Input: build the voice agent UI and tune the transcription model. Output: select the conversational owner and the speech owner with their boundary stated; do not collapse both into one skill.

## Anti-patterns and rationalizations

| Excuse | Reality |
|---|---|
| The request mentions a technology so that skill applies. | Mentions in quotes, history, or negation are not positive evidence. Route from the outcome and the live task. |
| Loading more skills is safer. | Every added skill costs context and can conflict. Prefer the smallest bundle that carries the required evidence. |
| The parent skill covers the child task. | Parents supply shared principles. Narrower work belongs to the child that owns it. |

## Verification checklist

- [ ] Outcome and positive evidence stated before bundle selection
- [ ] Incidental, historical, and negated mentions excluded
- [ ] Smallest bundle selected, with required dependencies only
- [ ] Near-neighbor boundaries and conflicts surfaced
- [ ] Re-routing tied to a named material change

