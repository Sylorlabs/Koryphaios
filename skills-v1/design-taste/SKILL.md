---
name: design-taste
description: Turn generic AI-looking web pages into distinctive, professional interfaces with deliberate typography, color, spacing, imagery, motion, and copy. Use when a page looks templated, slop-like, or forgettable, when a request asks for taste, polish, an Awwwards-level look, or a de-slopped hero, landing page, dashboard, or marketing site.
---

# Design taste

Taste is a set of named, defensible choices made for a specific subject, not a vague feeling and not a style trend. A page has taste when every visible decision can be traced to the subject, the audience, and the one job the page must do. A page reads as slop when its decisions could have been made for any other subject without changing a line.

Use this skill on the visible surface: composition, type, color, spacing, imagery, motion, and copy. It complements `visual-interface-design` (direction and state contracts), `interaction-design` (behavior), and `web-interface` (browser mechanics). It does not replace a brand the client already owns, and it never invents metrics, testimonials, customers, or capabilities to fill space.

## When to use it

Use it when any of these is true:

- The request says taste, polish, wow, premium, Awwwards, anti-slop, or "make it look designed".
- A new landing page, hero, portfolio, product page, or marketing site is being created from a blank brief.
- An existing page looks generic even though it works, and the fix is visual and copy-level, not behavioral.
- A model default sneaks in: cream background with serif and terracotta, near-black with one acid accent, purple gradients, Inter everywhere, a centered hero over a gradient mesh, or three identical feature cards.

Do not use it to override an approved brand system, to restyle native desktop or mobile surfaces with web conventions, or to change behavior, navigation, or data contracts. Those belong to their owning skills.

## Non-negotiables

1. **Ground the design in the subject.** Name the concrete subject, its audience, and its primary job in one sentence each before styling anything. Pull palette, type character, imagery, and vocabulary from that world: its materials, vernacular, and real content. If the same design would suit a software dashboard, a bakery, and a wedding venue, it is not grounded. Stop and re-derive.
2. **Spend boldness in one place.** Choose one memorable element (a composition, a type treatment, a photograph, an interaction) and keep everything around it quiet and disciplined. Loud everywhere reads as noise. This is also the removal rule: before shipping, delete one decorative element.
3. **A compact token system before code.** Write down the palette (4 to 6 named values), the typefaces and their roles, the spacing scale, the radius and shadow rules, and the layout idea in prose. Review that plan against the brief and against the generic default you would produce for any similar page. Revise any axis that reads as the default, then build.
4. **Hierarchy through size, weight, space, and contrast, not labels.** Do not reach for eyebrows, badges, or tracked-out ALL-CAPS labels to manufacture importance. Make the primary thing bigger, bolder, or better spaced than the secondary thing, and let the secondary thing be quieter, not labeled.
5. **Real content only.** Never fabricate testimonials, logos, metrics, user counts, or activities. Missing content is a design constraint to surface, not a slot to fill with plausible invention. Placeholder copy must be labeled as such.
6. **Render and critique, in the packet, before you submit.** A design that was never looked at is a guess. Open the built page at phone, tablet, desktop, and wide widths (390, 768, 1024, 1440), look at the resting states, and fix what you see. Screenshot review is part of the work, not an optional extra. The verification record must carry your own rendered inspection: captures or measurements from an actual browser render at those four widths (headless is fine, say so plainly), measured horizontal overflow at each width, computed display and body sizes, and console errors, plus one short visual critique note per width naming what actually changes between widths. A record appended by someone else after the fact, or static CSS reading alone, does not satisfy this rule: if you could not render, write "not rendered" and name the gap, and expect the work to be judged weaker for it.
7. **Show removals plainly, in one short line each.** In the spec or report, list each removed tell or left-out invented element ("Invented reviews: left out, none supplied") without longwinded justification of every deletion. Verbose defended deletions read as padding and draw the eye from the built result; a plain, complete list earns trust faster.
8. **Keep token discipline literal and checkable.** The token plan named in the spec must match the built CSS tokens value for value (palette roles, type scale steps and roles, the single spacing scale, radius and shadow logic), every scale step named must actually be used or dropped from the plan, and a token scan must find no drift between the plan and the page. A plan that describes a different page than the one built fails even when the page itself is good.
9. **Do not smuggle a tell back in as a technique.** Inspect the actual rendered effect against the subject and hierarchy, not the CSS function name. A decorative gradient wash or gradient headline added by inertia remains a warning sign; use a border, tonal step or solid fill when that communicates the idea more clearly. A gradient that convincingly models light, depth, material or another brief-specific role can earn its place; state the reason, render it and check readability. Respect a fixture's explicit constraints without mistaking them for universal design rules.
10. **Keep the boundary auditable.** Behavior, prices, terms, facts, and navigation stay byte-for-byte identical where the brief fixes them; the spec names them as unchanged, and any element that even looks like new behavior (a new link target, a new control) is either removed or called out explicitly as unchanged-scope.

## Concrete numbers

These are starting defaults to adapt to the subject and the existing system, not laws. When the repo already has tokens, reuse them; this scale fills gaps, it does not fight an established system.

### Typography

- Body text: 16 to 18px, line-height 1.5 to 1.65. Measure line length in characters: 45 to 75 characters for running prose, never past 80. Serif body text tolerates the longer end and wants slightly more line-height than sans.
- Type scale (ratio about 1.25 to 1.33 between steps): caption 12, small 14, body 16, lead 20, h3 24, h2 32, h1 48. Display sizes above 48 are for genuinely public, poster-like pages, and then they must earn it.
- Two typefaces at most, and if two, make them clearly distinct in character and role. One family used with weight and size variation is the safer default for product UI.
- Pairing examples that work: a characterful display face with a neutral text face; a serif for editorial body text with a grotesque for labels and data. Avoid reaching for the same family the last five generated pages used. Inter, Roboto, and Arial are fine when they are the product system, and are a tell when they are chosen by inertia for a public page.
- Tighten letter-spacing slightly on large headlines (about -0.02em at 48px and up), widen it slightly on small caps labels if used at all, and never set body copy in all caps.
- Align left for reading. Centered text is for a short display line or a title, never for paragraphs, and never as the default alignment for a whole page.

### Spacing and layout

- Use one spacing scale derived from a base unit (commonly 4 or 8px) and express every margin, padding, and gap on it. Arbitrary one-off gaps are the fastest visual tell of an unreviewed page.
- Start with more white space than feels necessary, then remove. Dense is a choice for data-heavy tools, not a default.
- Separate groups with space first. Reach for a border only when space and background contrast fail, and prefer a hairline or a tonal shift over a heavy rule. Never nest cards inside cards.
- Content width: cap reading columns at about 65 to 75 characters (roughly 680 to 760px at body size). Full-bleed is for imagery and atmosphere, not for paragraphs.
- Breakpoints follow content, not device names. Common working points are around 480, 768, and 1024px, adjusted to where the layout actually strains. Test at 390, 768, 1024, and 1440 widths and fix what breaks instead of defending the grid.
- Asymmetry, overlap, and grid-breaking elements are tools, not goals. Use them when the subject calls for energy; use a calm aligned grid when the subject calls for trust. Predictable childish chaos is as generic as predictable order.

### Color

- Build a palette of 4 to 6 values with named roles: ground, surface, ink, muted ink, accent, and one semantic set (danger, success, warning) only where the product needs it. A dominant color with a sharp accent beats timid evenly-distributed color.
- Work in HSL while choosing shades so lightness and saturation stay controllable, and define a shade ramp up front instead of inventing hex values per component. Greys picked from the accent hue read more designed than pure neutral grey.
- Text contrast: 4.5:1 for body text, 3:1 for large text, checked, not assumed. Greys on colored backgrounds are the classic failure: darken the text or lighten the ground, never ship low-contrast grey on a saturated fill.
- Color never carries meaning alone. Status and severity need a label, icon, or shape alongside color.
- Default palettes to consciously avoid unless the brief owns them: purple-to-blue gradients on white, warm cream with terracotta as an unexamined starting point, near-black with a single neon accent, and gradients used as decoration with no job. A gradient is acceptable when it models light, depth, or a real material.

### Radius, shadow, and depth

- Pick one radius logic and apply it by hierarchy: small radii for controls, larger for large surfaces, zero is a legitimate editorial choice. One radius on everything regardless of importance is a tell.
- Shadows model a light source: soft, diffuse, and tied to elevation. Two-part shadows (a tight contact shadow plus a wide ambient one) read as real; one flat `rgba(0,0,0,0.1)` stamp under every card reads as generated.
- Depth can come from overlap, tonal steps, and spacing alone. Flat is a valid system when executed consistently.

### Motion

- One orchestrated moment beats scattered effects. A single page-load sequence or one well-timed reveal is deliberate; fade-and-slide-up on every section and a hover bounce on every card is the generated default.
- Motion should answer a person's action (opening, expanding, confirming, moving an object) and show what changed. Ambient motion that draws attention is spent boldness, so budget it like the one memorable element.
- Durations: 150 to 300ms for state feedback, up to about 600ms for a deliberate reveal. Ease out for exits and entrances that respond to input. Animate `transform` and `opacity` only.
- Respect `prefers-reduced-motion` by going straight to the final state. Never loop decoration without an off switch on interactive surfaces.

### Imagery and art direction

- One strong real photograph beats five stock placeholders. Match lighting and crop across images used together, and give text a consistent contrast treatment over imagery (scrim, placement, or type size), never hope for the best.
- Show the actual subject: the product in use, the place, the people, the work. Abstract gradient art for a concrete product is usually slop covering for a missing subject.
- Icons: one stroke weight, one size grid, real meaning. A rounded-square tile above every heading is decoration impersonating structure; use an icon when it identifies, not when it fills.

### Copy

- Write the heading and its supporting line together, in plain language, from the user's point of view. Name things by what users understand, not by how the system is built inside.
- One short supporting paragraph at most in a hero. Prices stay with their terms, choices stay with the control that changes them, captions stay with what they caption.
- Active voice, sentence case, specific verbs. A call to action says exactly what happens: "Save changes", not "Submit". Keep the same verb through the flow: the button that says "Publish" produces a confirmation that says "Published".
- Errors explain what went wrong and what to do next, without apologizing and without vagueness. An empty state is an invitation to act, with the action named.
- Delete filler words before adding words. Copy that could appear on any competitor's page is slop in text form.

## AI tells to eliminate

Treat each item as a prompt to justify or remove, not as a permanent ban. When the brief, brand, or subject genuinely calls for one, keep it and be able to say why.

- Purple or blue gradient washes on white, gradient text on headlines.
- Warm cream background, high-contrast serif display, terracotta accent, arrived at by default.
- Near-black background with one acid-green or vermilion accent, arrived at by default.
- Inter (or the current fashionable family) used everywhere because it was the first reach, with no display character at all.
- Centered everything: centered hero, centered cards, centered footer, centered paragraph text.
- Three identical feature cards with a rounded-square icon tile and a bold two-word heading.
- Eyebrow labels in tracked-out ALL-CAPS above every heading, number markers (01 / 02 / 03) on content that is not a sequence, and meta strings joined with middle dots.
- One word in every headline italicized, bolded, or recolored to manufacture emphasis.
- Monospace small labels used as decoration rather than for actual tabular or code-like data.
- Cards nested in cards, identical soft shadows, one border-radius regardless of hierarchy.
- Pill buttons everywhere, arrow glyphs appended to every link, badges and glow as decoration.
- Fade-and-slide-up on every section, hover effects on elements that do nothing.
- Invented testimonials, logo walls, "10,000+ happy users", and star ratings with no source.
- Generic stock imagery that does not depict the subject, or imagery in mismatched lighting.

## Workflow: de-slop an existing page

1. **Look first.** Open the page as built, at desktop and phone width, before editing. Note the three biggest visual problems in order. Critique the biggest issue first; do not start by nudging padding.
2. **Name the subject and the job.** One sentence each: what this is, who it is for, what it must make happen. If either is missing from the brief, propose it explicitly instead of silently designing around a guess.
3. **Write the token plan.** Palette (4 to 6 named values), typefaces and roles, spacing base, radius and shadow logic, layout idea in one prose sentence. Check it against the generic default: would you produce this exact plan for a different subject? Revise the axes that fail.
4. **Fix in risk order.** Subject and hero first (what is the one memorable thing, does the offer read in three seconds), then hierarchy and type scale, then spacing and grouping, then color discipline, then imagery, then motion, then copy. Small polish last.
5. **Remove one thing.** Delete a decorative element, a redundant label set, or a card layer. Restraint is a feature you add by subtraction.
6. **Verify visually.** Reload at desktop, tablet, phone, and at the widest supported width. Check contrast, line length, overflow with long content, focus visibility, and reduced-motion behavior. Squint test: at arm's length the hierarchy should still read. Compare the weakest view against a real peer page and fix the largest gap.
7. **Report honestly.** State what was observed in a rendered page and what remains unverified. A plan, an unrendered file, or a screenshot never opened does not prove the result.

## Before and after checklist

Before shipping, every row must pass or carry a stated reason tied to the brief:

| Check | Pass condition |
| --- | --- |
| Subject | The palette, type character, imagery, and vocabulary could not belong to an unrelated product. |
| Three-second read | Offer, audience, and next action are clear without scrolling. |
| Type | Named scale in use, line length under 80 characters, no centered paragraphs, no all-caps body text. |
| Color | 4 to 6 named roles, contrast checked at 4.5:1 for text, no decorative gradient without a job. |
| Spacing | One scale governs gaps; groups separated by space before borders; no nested cards. |
| Depth | Radius and shadow follow hierarchy; shadows tied to a light source. |
| Motion | One orchestrated moment or action-tied feedback; reduced motion respected. |
| Imagery | Real subject depicted, consistent lighting, text contrast guaranteed over images. |
| Copy | Plain, specific, active voice; actions named consistently end to end; nothing invented. |
| Tells | No unexamined item from the AI tells list survives without a reason. |
| Verified | Rendered and inspected at phone, tablet, desktop, and wide widths; gaps stated. |

## Worked examples

### Example 1: SaaS landing page hero

Before: a centered hero on a purple gradient wash. An eyebrow label in small caps, a headline with one word in gradient italic, two pill buttons, three identical feature cards below with icon tiles. The subject is irrelevant; the same page sells payroll or dog walking.

After: name the subject first, say an invoicing tool for freelancers. Ground the palette in the subject's world: paper white ground, ink near-black-blue, one deep green accent taken from ledger paper and money, no gradient. Left-align the offer: the product's actual outcome in the headline, one supporting sentence, one primary action named by its result ("Send your first invoice") and one quiet secondary link. Replace the card trio with one real, working-feeling artifact from the product: a cropped invoice view with real amounts and a paid stamp, at full reading size, since the product itself is the memorable element. Type: a grotesque with character for display, the same family at smaller sizes for body, tabular numbers for amounts. Motion: none on load; the invoice responds to hover on its status control only.

### Example 2: Restaurant site that reads as a template

Before: cream background, thin serif headline with an italic accent word, two pill buttons, a grid of six rounded cards with stock food photos in mismatched light, invented reviews with five stars.

After: ground it in the actual room: a fourteen-table wood-fired place. The hero is one full-bleed photograph of the pass at service, shot warm, with the name and one line set large and left-aligned over a bottom scrim. Palette from the room itself: charcoal from the oven mouth, ash grey, one ember red used only for the booking action. Drop the review cards and the stock grid; the menu is a single aligned text list with prices beside dishes, which is how real menus read and how trust is earned. Body type is a readable serif at 17px with 1.6 line-height for the story section. One motion moment: the photograph settles from a slight scale on load, disabled under reduced motion. Copy names real constraints: seating count, typical wait, what to order first. Nothing is invented.

## Boundaries

- This skill owns visible taste decisions on web surfaces. Behavior and state contracts belong to `interaction-design`; browser and responsive mechanics to `web-interface`; formal accessibility conformance to the accessibility skills; the managed visual system and its evidence contract to `visual-interface-design`.
- When a repo already has a design system with tokens and components, taste work means using it well and removing drift, not inventing a competing one.
- A brief that explicitly asks for a look from the tells list wins over this skill. The tells list is a diagnostic, and the brief is always the authority.

[Sources](references/sources.md).
