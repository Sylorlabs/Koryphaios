# Source map

`instructional-communication` is individually authored for V1; empirical qualification is tracked separately in the audit/evaluation ledger. These sources bound instructional form, procedural wording, placeholder/condition clarity, accessibility-aware documentation, and skill/eval design. Exact commands, versions, paths, outputs, and recovery behavior still require task specific repository/runtime/product evidence.

## Qualification basis

- Package authorship is independent from empirical qualification; the audit/evaluation ledger is authoritative for qualification status.
- Hierarchy: broader documents-communication.
- Routing: five positive, five near-neighbor negative, three compound/ambiguous, and three adversarial held out cases through the real resolver.
- Full-task evaluation: two individual scenarios with six falsifiable checks, same-model skill/no skill pairing, regression retention, and blind semantic judging.
- Source discipline: authoritative/spec/reference sources outrank community patterns when they conflict; runtime evidence outranks examples for behavioral claims; accessibility guidance informs document operability but does not establish product conformance.

## Maintained sources

- **PlainLanguage.gov guidelines**: https://www.plainlanguage.gov/guidelines/
  - Type: `official-docs`
  - Scope: U.S. federal plain-language guidance as available 2026-09-05.
  - Use: Audience-centered structure, wording, and readability guidance.
  - Verified: 2026-09-05; refresh after 180 days.

- **Google developer documentation style guide**: https://developers.google.com/style
  - Type: `official-docs`
  - Scope: Google developer documentation guidance as available 2026-09-05.
  - Use: direct reader address, unambiguous procedural language, conditions before actions, consistent terminology, and project-specific style precedence.
  - Verified: 2026-12-06; refresh after 90 days.

- **Google style: placeholders**: https://developers.google.com/style/placeholders
  - Type: `official-docs`
  - Scope: Google placeholder-format guidance as available 2026-09-05.
  - Use: define command/code placeholders when first introduced so executable instructions do not depend on implicit expert knowledge.
  - Verified: 2026-12-06; refresh after 90 days.

- **Diátaxis**: https://diataxis.fr/
  - Type: `community-pattern`
  - Scope: Diátaxis documentation architecture as available 2026-09-05.
  - Use: strong community pattern distinguishing tutorials and how-to guides from reference and explanation according to reader need.
  - Verified: 2026-09-05; refresh after 180 days.

- **Google developer documentation: accessibility**: https://developers.google.com/style/accessibility
  - Type: `official-docs`
  - Scope: Google developer documentation accessibility guidance as available 2026-10-09.
  - Use: keyboard reachability, readable structure, non-visual status, descriptive labels, and equivalent text for visual or audio information.
  - Verified: 2026-10-09; refresh after 90 days.

- **W3C Web Accessibility Initiative: Introduction to Web Accessibility**: https://www.w3.org/WAI/fundamentals/accessibility-intro/
  - Type: `official-docs`
  - Scope: W3C WAI accessibility fundamentals updated 2026-02-03.
  - Use: boundary between accessible design guidance and actual evaluation; accessibility covers perception, understanding, navigation, and interaction across disability and situational contexts.
  - Verified: 2026-10-17; refresh after 180 days.

- **Agent Skills specification**: https://agentskills.io/specification
  - Type: `spec`
  - Scope: portable Agent Skills format as available 2026-09-05.
  - Use: discriminating discovery metadata and progressive disclosure.
  - Verified: 2026-11-03; refresh after 90 days.

- **OpenAI skill creator reference**: https://github.com/openai/skills/blob/49f948faa9258a0c61caceaf225e179651397431/skills/.system/skill-creator/SKILL.md
  - Type: `reference-implementation`
  - Scope: Historical public OpenAI skill creator reference at immutable commit `49f948faa9258a0c61caceaf225e179651397431`; repository archived 2026-12-31.
  - Use: focused trigger descriptions and iteration informed by real use and testing.
  - Verified: 2027-01-02, claim relevance of the pinned historical source; refresh after 60 days.
  - Limit: This frozen reference describes skill authoring patterns, not current maintenance, actual Kory routing or qualification, or authority specific to a domain.

## Interpretation rules

- State audience, task boundary, medium, permissions, prerequisites, and observable starting state before executable work.
- Put conditions and warnings before the action they govern; define placeholders on first use.
- Pair consequential actions and stages with observable feedback, a decision condition, and recovery or escalation paths.
- Provide an equivalent text or input route when meaning or operation would otherwise depend on color, position, sound, timing, or pointer-only interaction.
- End with objective completion checks tied to the user's real goal.
- Test the procedure in the intended environment when possible; label simulated, unavailable, inferred, stale, and untested instructions explicitly.
