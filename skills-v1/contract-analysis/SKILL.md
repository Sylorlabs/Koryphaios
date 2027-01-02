---
name: contract-analysis
description: Analyze commercial contracts for obligations, rights, dependencies, ambiguity, risk allocation, operational impact, and unresolved legal review needs. Use when the request specifically requires contract analysis, review this agreement, msa review, commercial terms review.
---

# Contract Analysis

## Responsibility

Identify parties, term, scope, deliverables, payment, service levels, data/security/privacy, IP, confidentiality, warranties, indemnity, liability, termination, renewal, assignment, change control, disputes, governing law, and operational notice obligations. Distinguish plain-language extraction from legal conclusions.

Verification focus: Cross-reference defined terms, schedules/exhibits, incorporated documents, dates, caps/exceptions, survival clauses, and conflicting provisions; map material obligations to owners and flag items requiring qualified legal advice.

Failure boundaries: Do not invent missing clauses, treat summaries as legal advice, ignore exhibits/definitions, or state enforceability without jurisdiction-specific qualified review.

## Hierarchy and routing

- Broader skills: reference-communication.
- No narrower bundled child is declared.

## Preserve the agreement's structure

Establish the document set, parties, jurisdiction, transaction type, version, signature status, and order of precedence. Keep quotations and defined terms exact. A commercial agreement may include software, services, goods, or a mixture; a source about one transaction type does not establish rules for all of them.

For each material obligation, identify who must do what, for whom, by when, under which condition, with what consequence. Follow references into definitions, exhibits, policies, amendments, and incorporated terms. Distinguish an absent clause from a document that was not supplied.

Trace exceptions around liability caps, indemnities, warranties, termination, renewal, notice, data use, confidentiality, and surviving obligations. Calculate a deadline only from a known triggering date and the contract's counting rule. Preserve competing interpretations when wording or precedence is unresolved.

Return a source linked issue record with the clause, operational consequence, uncertainty, responsible reviewer, and a proposed question or negotiation objective. Separate plain language extraction from jurisdiction dependent enforceability or legal advice. Do not rewrite exact evidence to a house style, invent missing protections, send notices, accept terms, or sign on the basis of an analysis request.

## Examples

- Good: an issue record cites the exact liability-cap clause and its schedule exception, states the operational consequence (notice must be served within the window in section X), flags the ambiguity between the cap and the indemnity carve-out, and routes enforceability to qualified legal review.
- Bad: summarizing the agreement in friendly prose and concluding the limitation "probably protects us." That mixes extraction with a legal conclusion and hides the exception that decides the risk.

## Antipatterns

| Pattern                                             | Why it fails                                                    | Correction                                                       |
| --------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------- |
| Ignoring exhibits, schedules, and definitions       | Material terms live there; the body alone misstates obligations | Follow every reference before concluding a clause is absent      |
| Treating an unsupplied document as a missing clause | Absence from the bundle is not absence from the contract        | Distinguish not-supplied from absent, and say which              |
| Computing a deadline from an assumed trigger date   | Counting rules and trigger events decide real deadlines         | Calculate only from a known trigger and the stated counting rule |
| Paraphrasing defined terms into house style         | Renames change legal meaning                                    | Keep quotations and defined terms exact                          |

## Verification checklist

- [ ] Document set, precedence order, parties, jurisdiction, and signature status established
- [ ] Material obligations mapped to owner, trigger, condition, deadline, and consequence
- [ ] Defined terms, exhibits, amendments, caps/exceptions, and survival clauses cross-referenced
- [ ] Extraction separated from jurisdiction-dependent enforceability; legal-review items flagged by owner
- [ ] Unresolved ambiguities preserved with competing interpretations, not silently resolved
- [ ] Verification discipline is marked unavailable unless required validation actually ran; document review alone is not passed
- [ ] Missing documents are distinguished from absent clauses, with a source-linked issue record carrying owners and negotiation objectives and with competing precedence and cap/indemnity interpretations preserved

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
