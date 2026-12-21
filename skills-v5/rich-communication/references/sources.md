# Source map

`rich-communication` is an individually authored V5 skill package. Empirical qualification is tracked separately in the audit and evaluation ledger, and this package makes no claim of same-model uplift or promotion.

## Basis

- The authority for which syntaxes render is the host: the `Rich responses` section of the repository `AGENTS.md` and the chat markdown renderer. The standards below bound the generic syntax only.
- Hierarchy: broader `documents-communication`. Near neighbors: `response-style` (voice), `data-visualization` (chart design), `visual-interface-design` (interface design), `dash-free-writing`.
- Boundary: this skill chooses and places rendered visuals when presenting to a reader. It does not design the visual or implement the renderer.

## Maintained sources

- **GitHub Flavored Markdown spec**: https://github.github.com/gfm/
  - Scope: GFM specification as available 2026-12-13.
  - Use: tables, task lists, fenced code as the portable baseline.
  - Verified: 2026-12-13; refresh after 180 days.
- **KaTeX supported functions**: https://katex.org/docs/supported.html
  - Scope: KaTeX supported TeX functions as available 2026-12-13.
  - Use: keep equations within what the renderer supports.
  - Verified: 2026-12-13; refresh after 180 days.
- **Agent Skills specification**: https://agentskills.io/specification
  - Scope: portable skill package format as available 2026-12-13.
  - Use: package structure and progressive disclosure.
  - Verified: 2026-12-13; refresh after 90 days.

## Interpretation rules

- The active host's rendering rules outrank generic Markdown conventions.
- A visual must have a text fallback. A mock is not proof of the real interface.
- Do not generalize one surface's rendering to another without evidence.
