---
name: sales-engineering
description: Run technical pre-sales around discovery, qualification, architecture fit, credible demos, security, integration evidence, and handoff. Use when the request specifically requires sales engineering, technical pre sales, solution engineer, customer technical demo.
---

# Sales Engineering

## Responsibility

Start with customer outcomes, environment, current workflow, stakeholders, decision criteria, constraints, security/integration needs, and timeline. Map product capability honestly to those needs, build demos/prototypes using real boundaries, and record gaps/assumptions for product and delivery teams.

Verification focus: Rehearse the exact customer scenario, validate integration/security claims with authoritative evidence, capture technical acceptance criteria, and hand off configuration, gaps, commitments, and ownership explicitly.

Failure boundaries: Do not invent roadmap commitments, fake integrations/data as production capability, oversell unsupported scale/security, or run generic feature tours disconnected from customer decisions.

## Hierarchy and routing

- Broader skills: technical-communication.
- No narrower bundled child is declared.

## Design a discriminating evaluation

Turn discovery into a small set of customer accepted technical and business criteria. Identify the decision owner, users, environment, required integration, data access, constraints, and consequences of doing nothing. Distinguish a feature demonstration from a proof of value, and a proof of value from production delivery.

Choose a representative customer workflow and state which parts are real, simulated, mocked, or unavailable. Rehearse the path including an important failure or recovery case. A successful demonstration with synthetic data cannot establish the customer's scale, security, compliance, or operating cost.

Bound the evaluation by scope, access, success evidence, responsibilities, and a stop or next decision. Resolve prerequisites before promising dates. Record product gaps and roadmap requests without presenting uncommitted work as a capability. Customer credentials and data stay within the agreed environment.

Close with the observed criteria, unresolved risks, customer feedback, and an explicit delivery handoff. Include configuration, ownership, commitments, and assumptions that must be revalidated. The technical communication parent governs accurate explanation; this child owns a customer specific buying evaluation, not a compulsory sales methodology or CRM workflow.

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.


## Worked examples

Worked case: a prospect needs proof that import preserves audit history. Good: agree the criteria up front, run the real import path on customer-shaped data, state plainly which parts are real and which are mocked, and rehearse the failure case where history conflicts. Bad: a polished feature tour on synthetic data that implies production compliance.

## Anti-patterns and rationalizations

| Excuse | Reality |
| --- | --- |
| A smooth demo on sample data proves production fit. | Synthetic success proves nothing about the customer scale, security, or operating cost. Label what was mocked. |
| Promise the roadmap item to close the deal today. | Uncommitted work presented as capability becomes a delivery failure and a trust failure. |
| Skip the failure case to keep the demo clean. | Rehearse recovery. Customers evaluate how the system behaves when their data breaks the happy path. |
| Features first, criteria later. | Criteria agreed after a tour are negotiated against your demo, not against their decision. |

## Verification checklist

- [ ] Decision owner, users, environment, and success criteria are recorded before any demo
- [ ] Evaluation is bounded by scope, access, success evidence, responsibilities, and a stop or next decision
- [ ] Real, simulated, mocked, and unavailable parts are labeled explicitly
- [ ] The rehearsed scenario includes an important failure or recovery case
- [ ] Gaps and roadmap requests are recorded without presenting uncommitted work as capability
- [ ] Handoff names configuration, ownership, commitments, and assumptions to revalidate
