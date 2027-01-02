---
name: procurement-vendor-evaluation
description: Evaluate vendors and procurement decisions through requirements, fit, security, reliability, economics, contracts, switching cost, and evidence. Use when the request specifically requires vendor evaluation, procurement decision, software vendor selection, rfp evaluation.
---

# Procurement Vendor Evaluation

## Responsibility

Define required outcomes, must-have constraints, users/operators, integration/data/security needs, service/support, implementation effort, total cost, contractual risks, portability, exit/migration, and vendor viability before scoring products. Weight criteria by consequence rather than feature count.

Verification focus: Use authoritative documentation, security/compliance evidence, referenceable customers where appropriate, hands-on trials with representative workflows, pricing/contract review, failure/support tests, and migration/exit analysis.

Failure boundaries: Do not award points for irrelevant features, accept roadmap promises as current capability, compare teaser pricing without total cost, or ignore data export and termination costs.

## Hierarchy and routing

- Broader skills: market-competitive-research.
- No narrower bundled child is declared.

## Make the comparison defensible

Separate disqualifying requirements from weighted preferences before reviewing proposals. Compare the same workload, service period, adoption assumptions, and contractual scope. A score cannot compensate for a missing mandatory data boundary or operational capability. Mark unknown evidence as unknown rather than assigning an optimistic score.

Before scoring, close a compact decision contract that states the decision and service period, the candidates and common workload, the mandatory gates applicable to this decision, the approved cost ceiling if supplied, the evidence status for each gate, and the owner of each unresolved item. Consider outcome fit, integration, data/security/privacy/residency, service/support, implementation feasibility, contractual risk, portability/exit, vendor viability, and affordability; distinguish requirements declared mandatory by the caller or by applicable constraints from weighted preferences. A failed mandatory gate is ineligible. An unresolved mandatory gate or material unknown cost is a hold until evidence closes it; weighted preferences cannot offset either condition. If a ceiling is material but missing, do not invent one.

Trace each consequential claim to current documentation, contract language, an independent assessment, a customer reference, or a representative trial. Distinguish certification scope from the actual service and deployment under review. Investigate subproviders, access, incident responsibilities, support, and update obligations in proportion to their supply chain risk.

Build total cost against the approved budget envelope using the same dated assumptions for every candidate. Include usage, infrastructure, internal engineering/operations effort, implementation, migration, training, support, growth, minimums/overages, renewal, export, egress, termination, and transition cost. Use base plus credible adverse cases when variable usage, growth, renewal, or exit can change affordability. Treat a budget breach as a failed gate unless an authorized owner changes the envelope; do not silently fund the gap from speculative savings.

Exercise a meaningful failure, support request, or data export when the evaluation requires operational evidence. Identify which functions remain possible when the vendor is unavailable or the contract ends. Define the recommendation rule, the condition that forces hold/rejection, and the recovery or exit path before declaring a winner.

## Finish the contract within the execution budget

When the caller supplies required artifacts, acceptance checks, or a time/tool/output budget, finish the smallest contract-complete artifact set before adding optional narrative. Preserve fixed input files such as the task README or evidence packet. When an evidence map is required, reconcile every named artifact to its actual ownership and evidence status using the caller's contract; explicitly note unavailable output. Prefer one concise gate/TCO table, one decision rule, and representative success, negative, and recovery evidence over exhaustive prose. Map every material claim to supplied evidence or mark it unavailable, inferred, stale, or unresolved. Stop expanding research, scoring detail, or prose once the remaining budget is needed to complete required artifacts and verification. Re-open or otherwise check the required outputs before claiming completion. For example, if the caller's evidence-map schema explicitly defines `produced`, `external-evaluator`, and `unavailable`, use those values exactly as documented and do not replace the contract with a different vocabulary.

Report the criterion weights, evidence gaps, sensitivity of rankings, rejected alternatives, and conditions of any recommendation. Route legal interpretation to contract analysis and the broader funding choice to business case analysis. Vendor selection does not grant authority to accept terms, purchase, or transfer customer data.

## Worked example

Three candidates are scored against one dated workload and service period. Before any weighting, a decision contract lists the mandatory gates (data residency, integration, exit and export, affordability against the approved ceiling) with an evidence status and owner for each. Vendor B has the richest feature set but cannot demonstrate data export, so it is ineligible regardless of score. Vendor A's total cost is built from the same assumptions as the others (usage, internal operations effort, migration, renewal, egress, termination) with an adverse-usage case; the recommendation names the conditions that would flip it, and the unknown support-response evidence is marked unknown rather than scored optimistically.

## Verification checklist

- [ ] Decision contract states the decision, service period, candidates, common workload, cost ceiling, and gate owners before scoring
- [ ] Disqualifying requirements are separated from weighted preferences; a failed mandatory gate makes a candidate ineligible
- [ ] Every candidate is compared on the same workload, period, adoption assumptions, and contractual scope
- [ ] Total cost includes usage, internal effort, implementation, growth, renewal, export, egress, and termination under dated assumptions
- [ ] Consequential claims trace to documentation, contract language, independent assessment, references, or a representative trial
- [ ] A failure, support, or export path is exercised when operational evidence is required, and the exit path is defined
- [ ] Unknown evidence is marked unknown, and the recommendation states what would change it

## Anti-patterns and rationalizations

| Temptation | Reality |
|---|---|
| "Highest feature score wins" | Feature count is not consequence weight; a failed mandatory gate disqualifies regardless of score |
| "The roadmap covers our gap next year" | Roadmap promises are not current capability; evidence must describe the service being bought now |
| "Teaser price is lower, so it is cheaper" | Compare total cost on the same assumptions, including internal effort, renewal, and exit |
| "No evidence on support, assume average" | Unknown evidence stays unknown; an optimistic default score hides exactly the risk being evaluated |
| "We can always leave later" | Switching cost, export format, and egress pricing decide that; test the exit path before signing |
| "Certified once, certified for our deployment" | Certification scope may not match the actual service and deployment under review |

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
