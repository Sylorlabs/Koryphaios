---
name: information-architecture
description: Organize concepts, navigation, labels, relationships, and findability across products, tools, APIs, and documents. Use when a task requires information architecture, taxonomy, navigation structure, settings organization, or findability work.
---

# Information architecture

Model the domain people must recognize, understand, and find, not the implementation that stores it. Inventory concepts, content, actions, relationships, terminology, audiences, permissions, lifecycle, scale, and evidence of the words people actually use. Treat internal team ownership, database tables, or current navigation as inputs to inspect, not default organizing principles.

Use one hierarchy only where a primary parent-child relationship is truthful. Introduce facets, cross-links, search/filters, contextual entry points, or multiple routes when a single tree would distort the domain or force unlike things together. Keep categories mutually intelligible even when they cannot be perfectly exclusive.

Labels should be specific, distinguishable, understandable without hidden context, and grounded in task/user language. Preserve orientation: people should be able to tell where they are, recognize destinations, recover from a wrong route, and reach important content through appropriate alternate paths. Do not rely on fixed navigation-item or taxonomy-size counts as universal rules.

Verify findability with representative tasks and realistic wording. Record where people start, what label/path they expect, choices/backtracking, successful destination, and failure patterns. Tree tests or equivalent evidence can isolate hierarchy/label strength; stakeholder preference alone is not findability evidence.

Keep behavior/state transitions with `interaction-design`, visual treatment with `visual-interface-design`, and storage normalization with engineering.

## Deliverable discipline

Produce a complete initial concept inventory, hierarchy and label rationale, entry-path model, and findability plan early. In a bounded evaluation honor the stated budget; in ordinary work revise the architecture when observed findability, a changed role/scope constraint, or contradictory evidence alters the decision. Preserve the rationale and distinguish revisions from verified behavior.

Label every material claim as observed, sourced, assumption, or hypothesis, and label every required element as produced, external, or unavailable with the reason. When the environment supplies only authored records, treat those records as the whole evidence base: trace each one from a claim, and mark anything that needs an unavailable participant, tree test, or runtime as unavailable rather than omitting it. A complete deliverable that states its gaps is worth more than an unfinished one that hides them.

## Worked example

Input: an admin console where billing, access, integrations, audit history, and workspace controls are scattered and users cannot predict where each lives. Output shape that satisfies this skill:

```text
Inventory: concepts (workspace, member, role, subscription, integration, audit event), actions (invite, grant, connect, export), audiences (owner, admin, billing contact), lifecycle (member leaves, subscription lapses).
Hierarchy decision: primary tree by object owned by the workspace (People, Billing, Integrations, Activity), because users think in those nouns; settings that act on the current workspace sit under the object they change, not in one global Settings bucket.
Labels grounded in support language: "People and access" not "Identity management"; "Audit history" not "Events log".
Findability check: 5 representative tasks ("Revoke a contractor's access", "Download last month's invoice", "See who changed a role") with expected first click and backtracking recorded; repeated wrong turns or uncertainty may indicate a label or hierarchy failure, not a user failure. Check the observed goal, role and expected alternative routes; a legitimate multi-step path or a single guess alone does not establish the cause. State the labeling hypothesis and the next findability check that could disconfirm it.
```

Decision rule shown: organize by the noun users bring to the task, and prove it with tasks worded as users word them, not with stakeholder preference.

## Verification checklist

- [ ] Concept, content, action, and relationship inventory exists and names audiences, permissions, and lifecycle
- [ ] One hierarchy is used only where a primary parent is truthful; facets or cross-links cover the rest
- [ ] Labels are user language, distinguishable without hidden context, and orientation is preserved
- [ ] Findability was checked with representative tasks in realistic wording, with start point, expected path, backtracking, and failure pattern recorded
- [ ] Interaction behavior, visual treatment, and storage normalization are handed to their owning skills, not absorbed here

## Anti-patterns and rationalizations

| Excuse | Reality |
|---|---|
| "Mirror the database tables as the navigation." | Storage is an input to inspect, not an organizing principle. Users recognize tasks and objects, not your schema. |
| "One tree can hold everything if categories are tidy enough." | Unlike things forced under one parent get undiscoverable. Use facets, search, or cross-links where one tree would distort the domain. |
| "Stakeholders approved these labels, so findability is done." | Preference is not evidence. Run representative tasks with realistic wording and record backtracking. |
| "Add a top-level Settings page for everything not yet categorized." | A misc bucket hides ownership and lifecycle differences. Place each control under the object it acts on. |
| "Renaming the label fixes the confusion." | First check whether the hierarchy itself puts the destination in an unpredictable parent. |

[Sources](references/sources.md).
