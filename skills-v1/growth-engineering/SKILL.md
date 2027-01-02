---
name: growth-engineering
description: Engineer product growth loops with trustworthy acquisition, activation, retention, referral, experimentation, instrumentation, and guardrails. Use when the request specifically requires growth engineering, activation funnel, growth loop, referral system.
---

# Growth Engineering

## Responsibility

Map the growth mechanism from source through activation and retained value, including identity, attribution, incentives, abuse, instrumentation, and downstream quality. Prefer compounding product loops over isolated conversion tricks and protect user trust, deliverability, and marketplace quality.

Verification focus: Instrument full funnels with valid denominators, run controlled experiments where appropriate, monitor retention/quality/abuse guardrails, and reconcile attribution or referral credit to authoritative events.

Failure boundaries: Do not optimize signup conversion while degrading retained value, create incentives without fraud modeling, dark-pattern consent, or claim channel causality from last-touch attribution alone.

## Hierarchy and routing

- Broader skills: product-analytics.
- No narrower bundled child is declared.
- Required skills: product-analytics.

## Build and test the mechanism

Identify the limiting step between a qualified arrival and repeated useful behavior. State what the intervention changes, why that should affect the next step, and which downstream harm could offset the gain. A referral loop needs a genuine recipient benefit, attribution rules, reward liability, consent, and defenses against self referrals or repeated claims.

Define eligibility, assignment, exposure, attribution window, and success before launching an experiment. Use stable identities and authoritative qualifying events. Reconcile duplicate, delayed, reversed, and fraudulent events before issuing credit. Do not let a client supplied success event create an unbounded reward or bypass account authority.

Treat sample ratio mismatch or inconsistent exposure as evidence of an experiment defect until investigated. Keep conversion, retained value, revenue quality, support burden, complaints, and abuse separate so an attractive aggregate cannot hide a worse product. Account for immature cohorts and changes in channel mix.

Ship only within the authorized product and audience. Record rollout limits, observation duration, rollback conditions, and whether the intervention actually changes retained value. Under a fixed task budget or sealed evidence, complete the minimum evidence contract before elaborating: state the decision and boundary; map the mechanism; name authoritative identity, events, and denominator; define guardrails and rollback; give one success plus one negative or recovery check; and label unavailable or unresolved evidence. Stop rather than inventing unavailable runtime results or adjacent statistical work. The parent owns valid measurement; this child owns the implementation and evaluation of a growth loop, not a mandate to use referrals or any particular growth tactic.

## Workflow

1. **Map the mechanism end to end.** Source, arrival, activation, retained value, and the referral or invitation edge if one exists, with identity, attribution, incentives, and abuse modeled at each step.
2. **Name the limiting step.** Pick the single step between qualified arrival and repeated useful behavior that the intervention changes, and state why it should move downstream retained value, not only the local metric.
3. **Define the experiment contract before launch.** Eligibility, assignment, exposure, attribution window, primary metric with a valid denominator, guardrail metrics, observation duration, and rollback conditions.
4. **Reconcile before rewarding.** Authoritative qualifying events only; duplicate, delayed, reversed, and fraudulent events are reconciled before credit, referral reward, or readout.
5. **Read results against guardrails.** Retained value, revenue quality, support burden, complaints, abuse, and sample-ratio health are reported alongside the headline metric.

## Worked example

Situation: a referral program lifts signups 20 percent but day-30 retention of referred users is down.

- Mechanism check: referrals reward account creation, a client-supplied success event can create credit, and referrals to oneself were not excluded. The local metric improved while retained value fell, exactly the failure this skill exists to prevent.
- Correction: credit only on an authoritative activation event (first completed core action), dedupe by stable identity, exclude referrals to oneself, and cap reward liability. Re-run retention by cohort with immature cohorts excluded.
- Readout: signup lift is reported next to retained value, abuse rate, and support burden; rollout continues only if retained value is not degraded and guardrails hold.

## Common rationalizations

| Excuse                                                | Reality and correction                                                                                                                                               |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Signups are up, growth works"                        | Acquisition without retained value is cost, not growth. Report retained value and quality guardrails beside conversion, on mature cohorts.                           |
| "Last-touch attribution proves the channel caused it" | Last-touch is a bookkeeping rule, not causality. Use controlled exposure and assignment, and treat sample-ratio mismatch as an experiment defect until investigated. |
| "Rewards will sort themselves out"                    | Every incentive needs fraud modeling before launch: self-referral, repeated claims, and client-supplied success events that mint unbounded credit.                   |
| "The aggregate metric is fine"                        | Aggregates hide harm. Keep conversion, retention, revenue quality, support burden, complaints, and abuse separate.                                                   |
| "We can read the cohort now"                          | Immature cohorts understate retention. Wait out the observation window or label the readout preliminary with its immaturity stated.                                  |

## Verification checklist

- [ ] The full mechanism from source to retained value is mapped, including identity, attribution, incentives, and abuse.
- [ ] Eligibility, assignment, exposure, attribution window, denominator, and success definition were fixed before launch.
- [ ] Credit and readout reconcile to authoritative events, with duplicates, reversals, and fraud excluded.
- [ ] Guardrail metrics (retention, quality, support burden, complaints, abuse) are reported separately from the headline metric.
- [ ] Sample-ratio and exposure inconsistencies were checked and investigated before any causal claim.
- [ ] Rollout limits, observation duration, and rollback conditions are recorded and were honored.
- [ ] Conflicting-stakeholder pressure, capacity and cost, and attractive-option reversibility and opportunity cost are addressed, with inferred or unresolved labels where values are absent.
- [ ] Representative negative, interruption, and recovery scenarios are provided and labeled simulated.

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
