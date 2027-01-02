---
name: rich-communication
description: Show instead of describe using the active harness's rich surfaces (inline HTML, charts, color swatches, math, tables, styling, and markdown in questions and options). Use when a visual, numeric, structured, or math result is faster to judge by seeing. Not for chart or UI design, renderer code, or exact transcription.
---

# Rich communication

Use the harness's own rendering to put the evidence in front of the reader at the moment they decide. If the user would have to imagine a color, icon, layout, curve, or equation from prose, draw it instead. If prose or a plain list is just as clear, stay plain. Rich output is a tool for judgement, not decoration, and one good visual beats several.

## Choose the form

Use **one** primary visual form per dataset or decision. Never output both a `chart` block and a GFM table for the same numbers: for a numeric series, lead with a one-sentence headline takeaway naming the measured endpoints and any missing measurement, giving its cause only when supported by the supplied evidence (otherwise say the cause is unknown; when a point is missing, state explicitly that the gap prevents establishing a complete unbroken trend across the series), followed by a single `chart` block and a concise plain-text summary listing every measured value with its unit and naming any missing item; use a GFM table alone only when comparing multiple attributes across options. Keep emphasis minimal and avoid decorative inline styling on routine prose.

| Content | Form |
| --- | --- |
| Compare options on several attributes | GFM table |
| Numbers over categories or time | fenced `chart` block (`bar`, `line`, `pie`) |
| Candidate colors or themes | fenced `color` block |
| Layout, icon, card, or diagram mock | fenced `html` block |
| Equations | `$...$`, `$$...$$`, or fenced `math` |
| One word that needs emphasis | `[text]{accent, bold}` or `==mark==`, sparingly |

Syntax is defined by the host. Check the project's rich response rules (for example the `Rich responses` section of the repository `AGENTS.md`) instead of assuming. `html` blocks run with no scripts, no forms, no network, and only data or blob images, so build them with inline CSS and inline SVG only:
- Use `currentColor` and inherited text color instead of hard-coded grays or dark-only fills so visuals stay legible on both light and dark themes.
- Size icon and diagram previews for easy visual comparison (at least 64px for icons), wrap each candidate in `<figure>` with a visible `<figcaption>`, and use subtle CSS `@keyframes` gated by `@media (prefers-reduced-motion: reduce)` when a candidate includes motion.
- Math is KaTeX, so avoid unsupported commands. Prefer the user's `accent` color over custom colors.

## Put visuals where the decision happens

When a question's choices are visual, place the visual inside the question or each option, not in an earlier message the reader must scroll back to. The `ask_user` question and its options render as markdown in the question card, so each option can carry its own `html` block, swatch, or equation. Keep the option's raw text a clear label, because that raw text is what is returned as the answer. Offer two to four numbered options (`1.`, `2.`, `3.`) with your recommendation first, and mark the recommended option plainly in its option text (for example `(recommended)`) so the recommendation and answer handles survive without visuals. Before sending, re-check every drawn shape against the source description element by element (outline, marks, motion, colors) and drop any invented detail; put each candidate's shape summary in visible prose outside the visual block, not only in captions or `aria-label`, and confirm the recommendation survives in plain text if the block never renders.

Keep the delivered output clean and ready for the reader:
- Start directly with the question, report, or requested artifact. Do not include tool-lookup narration, workspace exploration chatter, stray empty code blocks, or internal metadata field names in the final text.
- Never append meta headings, self-audit blocks, or evaluator footers (such as `Surface check` or `Completion evidence`) to user-facing replies. Always include one brief inline sentence stating the observation boundary (for example, that the rendered visual was not observed live and no missing measurements were rerun or interpolated), folded naturally into the reply rather than a separate section.
- Surfaces that are not confirmed to render rich syntax, such as button labels, terminal output, commit messages, files, and exported documents, must be bare plain text only. Even when delivering a plain-text output inside a chat reply, do not wrap it in a code fence (not even ` ```text `), markdown heading, table, or inline styling, and do not add rendering meta-commentary to it. Never assume a surface renders markdown because another one does.

## Keep it honest and survivable

Every visual needs a concise, visible plain text equivalent: a label and short shape summary for diagrams or icons, or every measured value with its unit plus any missing items in prose beside a chart, so the answer still works where the block does not render and for screen readers. Keep that fallback brief rather than duplicating the dataset in a second rich block. A mock is a sketch of intent, not evidence that the real interface looks that way, so say so plainly and do not present it as a verified screenshot. Chart data must be the real values with units, never invented to look plausible, and missing measurements must stay explicitly missing (`null` in chart data and stated as missing in text, with a cause only if the evidence supplies one and otherwise marked cause unknown; never `0`, interpolated, or smoothed into an unbroken trend). Do not use color as the only carrier of meaning.

If the user asks for plain output, or the surface is known to be plain, comply. A later instruction for the current reply overrides this skill. If the task is to design the chart, the interface, or the renderer itself, that belongs to the design or engineering skill. This skill only governs how you present results to the reader.

## Completion evidence

Match the chosen rich form to the target surface's documented rules, keep the concise plain-text fallback beside every visual, and state the observation boundary in one brief inline sentence (never claiming live rendering was observed unless you actually saw it, and never appending a separate meta or surface-check section). Read [the source map](references/sources.md) when refreshing the basis for this package.


## Worked examples

Good: one headline sentence with measured endpoints, one chart block, then a prose summary listing every value with units and naming the missing point. Bad: a chart plus a table of the same numbers, with zero-filled gaps presented as a smooth trend.

## Anti-patterns and rationalizations

| Excuse | Reality |
| --- | --- |
| Show both a chart and a table so it is thorough. | Duplication forces the reader to reconcile two forms. Pick one primary form per dataset. |
| Fill the missing month with zero so the line looks complete. | Missing stays missing. State the gap and that it prevents a complete trend claim. |
| Put invented sample values in the demo chart. | Chart data must be real measured values, never plausible inventions. |
| Describe the diagram in prose instead of drawing it. | If the reader must imagine a shape, draw it. Prose-only is the failure this skill prevents. |

## Verification checklist

- [ ] One primary visual form per dataset or decision, never chart plus table for the same numbers
- [ ] Chart values are real measurements with units; missing points stay null and are named as missing in prose
- [ ] Every visual has a brief plain-text equivalent beside it
- [ ] Visual sits in the question or option where the decision happens, not in an earlier message
- [ ] Recommendation survives in plain text if the block never renders
- [ ] Observation boundary stated in one inline sentence, with no appended meta section
- [ ] Plain-text surfaces receive bare text with no rich syntax
